import { spawn, type ChildProcess } from "child_process";
import { homedir } from "os";
import { delimiter, join } from "path";
import { StringDecoder } from "string_decoder";
import { validateEnv } from "@/lib/env";
import { scrubSecretsFromText } from "@/lib/log-scrub";
import { log } from "@/lib/logger";
import { CLI_KILL_GRACE_MS } from "./cancellation";

/**
 * How the CLIs that read an audited repo (Claude, Codex, the graph indexer)
 * start, stop and give their output.
 *
 * The CLI runs inside the audited repo, which is untrusted input. Three rules
 * follow from that:
 *  - its env is an allowlist: the worker's own secrets (database URL, auth
 *    secret, API and encryption keys) never reach a process the repo can steer;
 *  - a stop (cancel, timeout, too much output) ends the whole process group:
 *    SIGTERM, then SIGKILL at the end of the grace period, also when the CLI
 *    ignores SIGTERM or has already exited, so no tool the CLI forked outlives
 *    a stopped run;
 *  - its output is bounded: stdout has a cap, and of stderr only a tail with
 *    the secrets masked stays in memory.
 */

/** The most stdout one CLI call may produce. Past it the call fails. */
export const CLI_STDOUT_MAX_BYTES = 32 * 1024 * 1024;

/** How much of the masked stderr `CliProcessOutput.stderrTail` keeps, from its end. */
export const CLI_STDERR_TAIL_CHARS = 64 * 1024;

/** The longest stderr line that is kept; a longer one becomes the marker below. */
const STDERR_LINE_MAX_BYTES = 16 * 1024;
const STDERR_LINE_DROPPED = "[stderr line dropped]";

const BYTES_PER_MIB = 1024 * 1024;

/** The CLI wrote more to stdout than the call allows, so the call was stopped. */
export class CliOutputTooLargeError extends Error {
  readonly code = "output_too_large";
  /** Safe to show to a user: fixed text, no path and no CLI output. */
  readonly publicMessage: string;

  constructor(limitBytes: number) {
    const limit =
      limitBytes % BYTES_PER_MIB === 0 ? `${limitBytes / BYTES_PER_MIB} MiB` : `${limitBytes} bytes`;
    const publicMessage = `The CLI produced more output than the limit (${limit}).`;
    super(publicMessage);
    this.name = "CliOutputTooLargeError";
    this.publicMessage = publicMessage;
  }
}

export type CliKind = "claude" | "codex" | "graph";

/** What every CLI needs to run and log in: binaries, home, user, locale. */
const BASE_ENV_NAMES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
] as const;

/** A corporate proxy or CA must keep working for the CLI's own API calls. */
const NETWORK_ENV_NAMES = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

const CLAUDE_ENV_NAMES = ["USE_BUILTIN_RIPGREP", "DISABLE_AUTOUPDATER"] as const;

const CODEX_ENV_NAMES = ["CODEX_CA_CERTIFICATE"] as const;

/** Copies each name the parent sets; a name the parent does not set stays out. */
function copyFromParent(target: Record<string, string>, names: readonly string[]): void {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) target[name] = value;
  }
}

/**
 * The CLI child's whole env, built from an allowlist. Nothing else from the
 * worker env goes in: the operator adds the names a non-standard login needs
 * (Bedrock, Vertex) through AUDIT_CLI_ENV_PASSTHROUGH, and startup refuses a
 * passthrough name that is one of the app's own settings.
 */
export function buildCliEnv(kind: CliKind): NodeJS.ProcessEnv {
  const appEnv = validateEnv();
  const env: Record<string, string> = {};

  copyFromParent(env, BASE_ENV_NAMES);
  copyFromParent(env, appEnv.AUDIT_CLI_ENV_PASSTHROUGH);

  switch (kind) {
    case "claude":
      copyFromParent(env, NETWORK_ENV_NAMES);
      // Empty, so the CLI uses its subscription login and never bills the
      // instance API key.
      env.ANTHROPIC_API_KEY = "";
      // An unset (or empty) CLAUDE_CONFIG_DIR means the CLI's own default
      // login. Spelling out any directory, even ~/.claude, points the CLI at
      // another credential store and it answers "Not logged in".
      if (appEnv.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = appEnv.CLAUDE_CONFIG_DIR;
      copyFromParent(env, CLAUDE_ENV_NAMES);
      break;
    case "codex":
      copyFromParent(env, NETWORK_ENV_NAMES);
      // Same rule: unset or empty means the CLI's own ~/.codex.
      if (appEnv.CODEX_HOME) env.CODEX_HOME = appEnv.CODEX_HOME;
      copyFromParent(env, CODEX_ENV_NAMES);
      break;
    case "graph":
      // No login of another CLI, and no proxy: a proxy URL can hold a password.
      // An operator who needs one adds it to the passthrough. A user-level
      // install puts the indexer in ~/.local/bin, which the PATH of a service
      // can leave out.
      env.PATH = [join(homedir(), ".local", "bin"), env.PATH].filter(Boolean).join(delimiter);
      break;
  }

  // Next.js augments `NodeJS.ProcessEnv` with a required `NODE_ENV`: true for
  // this process's own env, not for a child's. The assertion keeps the child
  // env to the allowlist instead of adding a variable to satisfy the type.
  return env as unknown as NodeJS.ProcessEnv;
}

export type SpawnCliOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Written to the CLI's stdin, which is then closed. Without it, stdin stays with the caller. */
  stdin?: string;
  /** Default: `CLI_STDOUT_MAX_BYTES`. */
  maxStdoutBytes?: number;
};

export type CliProcessOutput = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  /** The last `CLI_STDERR_TAIL_CHARS` characters of stderr, from a line start, secrets masked. */
  stderrTail: string;
};

type CliStopReason = "terminate" | "timeout" | "cancel" | "output_too_large" | "stdin";

export interface CliProcessHandle {
  child: ChildProcess;
  /** Settles on the first exit; never rejects. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /**
   * SIGTERM to the group, then SIGKILL to the group at the end of the grace
   * period, also when the CLI itself exited in time: a tool it forked can
   * ignore SIGTERM. Idempotent while the group is ours.
   */
  terminate(reason?: CliStopReason): void;
  /** The leader and its process group are gone. Always wait before reusing the checkout. */
  readonly finished: Promise<void>;
  /** First stop wins. Wait for done before reusing a store the group can write. */
  readonly stop?: { reason: CliStopReason; done: Promise<void> };
  /** Bounded, masked diagnostics even when output rejects or a pipe stays open. */
  readonly stderrTail: string;
  /**
   * Resolves when the CLI has exited and its stdio has closed, for any exit
   * code. Rejects:
   *  - with the spawn error, when the CLI did not start;
   *  - with the stdin error, when the CLI closed stdin before it read the
   *    whole input; the CLI is stopped;
   *  - with `CliOutputTooLargeError`, when stdout passed the cap; the CLI is
   *    stopped, and the rejection comes after its exit.
   */
  output: Promise<CliProcessOutput>;
}

type ExitResult = Awaited<CliProcessHandle["exited"]>;

/**
 * The process groups of the CLI children, by leader pid, each with the token
 * of the handle that owns it. A tool can keep using the checkout after the
 * leader exits and after every pipe closes. Keep its group until it is gone.
 *
 * `next dev` loads a separate copy of this module for each bundle. The state
 * lives on globalThis, so the signal hook that `instrumentation.ts` installs
 * reaches the CLIs an API route spawned.
 */
interface CliGroupState {
  groups: Map<number, symbol>;
  exitHookInstalled: boolean;
  disposeSignalHook: (() => void) | undefined;
}

const GROUP_STATE_KEY = Symbol.for("vibeaudit.cli-process-groups");

function groupState(): CliGroupState {
  const holder = globalThis as unknown as Record<symbol, CliGroupState | undefined>;
  return (holder[GROUP_STATE_KEY] ??= {
    groups: new Map(),
    exitHookInstalled: false,
    disposeSignalHook: undefined,
  });
}

/**
 * SIGKILL to every registered CLI group, then an empty registry. Synchronous,
 * so it runs in an `exit` listener and in a signal listener before the
 * process ends.
 */
export function killLiveCliProcessGroups(): void {
  const { groups } = groupState();
  for (const pid of groups.keys()) signalGroup(pid, "SIGKILL");
  groups.clear();
}

/**
 * A worker that exits (SIGTERM, a forced close, a crash that still reaches
 * `exit`) must not leave a CLI running in a repo. Only synchronous work runs
 * in an `exit` listener, and `process.kill` is synchronous.
 */
function installExitHook(): void {
  const state = groupState();
  if (state.exitHookInstalled) return;
  state.exitHookInstalled = true;
  process.once("exit", killLiveCliProcessGroups);
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * For the Next.js server, which spawns CLIs from API routes and can stop on a
 * signal without reaching `exit`. `detached: true` takes the CLI out of the
 * terminal's process group, so Ctrl+C or a closed terminal no longer reach
 * it, and `next dev` SIGKILLs its server process 100 ms after SIGINT. Each
 * listener kills the live groups at once. A listener alone on its signal
 * removes itself and raises the signal again, so the process still stops the
 * way Node's default does. Installed once per process; returns the disposer.
 *
 * The worker does not use this. A CLI killed while its job still runs turns
 * into a job error; the worker closes its BullMQ workers with force first,
 * which leaves the run to the watchdog, and the `exit` hook kills the groups.
 */
export function killCliGroupsOnSignals(): () => void {
  const state = groupState();
  if (state.disposeSignalHook) return state.disposeSignalHook;

  const listener = (signal: NodeJS.Signals) => {
    killLiveCliProcessGroups();
    if (process.listenerCount(signal) === 1) {
      process.removeListener(signal, listener);
      process.kill(process.pid, signal);
    }
  };
  for (const signal of STOP_SIGNALS) process.on(signal, listener);

  const dispose = () => {
    for (const signal of STOP_SIGNALS) process.removeListener(signal, listener);
    state.disposeSignalHook = undefined;
  };
  state.disposeSignalHook = dispose;
  return dispose;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    // Negative pid = the whole group: the CLI and every process it forked.
    process.kill(-pid, signal);
  } catch (error) {
    // ESRCH: the group is already gone, nothing left to signal.
    if (!hasErrnoCode(error, "ESRCH")) {
      log.warn("[CLI] failed to signal process group", {
        pid,
        signal,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

const BEARER_AT_END = /\bbearer\s*$/i;
/** The label and its preceding character, plus one optional trailing space. */
const DROPPED_LINE_END_CHARS = 7;

/**
 * The tail of stderr, masked line by line as it arrives.
 *
 * The raw text is never stored: a secret can be split between two chunks, and
 * a cut of raw text can leave half of one that no pattern matches. So only a
 * whole line is masked, a line too long to hold is dropped whole, and the tail
 * is cut at a line start. No secret pattern crosses a newline except Bearer,
 * between the label and its value; `afterBearer` carries that over.
 */
class StderrTail {
  private readonly decoder = new StringDecoder("utf8");
  /** Masked lines, at most about twice the window between two trims. */
  private kept = "";
  /** The raw line that has no newline yet; of a dropped line, only its end. */
  private line = "";
  private lineBytes = 0;
  private afterBearer = false;

  push(chunk: Buffer): void {
    // Count the original bytes, even when a UTF-8 character straddles chunks.
    // Decode the LF too so an incomplete character cannot cross a newline.
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      this.lineBytes += end - start;
      this.extendLine(this.decoder.write(chunk.subarray(start, end + 1)).slice(0, -1));
      this.endLine("\n");
      start = end + 1;
    }
    if (start < chunk.length) {
      this.lineBytes += chunk.length - start;
      this.extendLine(this.decoder.write(chunk.subarray(start)));
    }
  }

  finish(): void {
    if (this.lineBytes === 0) return;
    this.extendLine(this.decoder.end());
    this.endLine("");
  }

  snapshot(): string {
    // Until EOF an incomplete line may end inside a secret the scrubber
    // cannot recognize yet. Keep it pending for the eventual final output.
    return tailFromLineStart(this.lineBytes ? this.kept + STDERR_LINE_DROPPED : this.kept);
  }

  private extendLine(piece: string): void {
    const line = this.line + piece;
    if (this.lineBytes <= STDERR_LINE_MAX_BYTES) {
      this.line = line;
      return;
    }
    // Collapse trailing whitespace, keeping the word boundary if the next
    // chunk begins with Bearer. The label itself can span several chunks.
    const trimmed = line.trimEnd();
    this.line = trimmed.slice(-DROPPED_LINE_END_CHARS) + (trimmed.length < line.length ? " " : "");
  }

  private endLine(newline: "\n" | ""): void {
    const masked = this.lineBytes > STDERR_LINE_MAX_BYTES ? STDERR_LINE_DROPPED : this.mask(this.line);
    // The masks can make a line longer than the whole window.
    this.kept += (masked.length < CLI_STDERR_TAIL_CHARS ? masked : STDERR_LINE_DROPPED) + newline;
    // Not on every line: a trim copies the window.
    if (this.kept.length > 2 * CLI_STDERR_TAIL_CHARS) this.kept = tailFromLineStart(this.kept);

    if (this.line.trim() !== "") this.afterBearer = BEARER_AT_END.test(this.line);
    this.line = "";
    this.lineBytes = 0;
  }

  private mask(line: string): string {
    if (line === "") return line;
    if (!this.afterBearer) return scrubSecretsFromText(line);
    const label = "Bearer ";
    return scrubSecretsFromText(label + line).slice(label.length);
  }
}

/** The last `CLI_STDERR_TAIL_CHARS` characters, from the first line start among them. */
function tailFromLineStart(text: string): string {
  const cut = text.length - CLI_STDERR_TAIL_CHARS;
  // Every line is shorter than the window, so a line always starts inside it.
  return cut <= 0 ? text : text.slice(text.indexOf("\n", cut - 1) + 1);
}

/** Writes the input, collects the bounded output: see `CliProcessHandle.output`. */
function collectOutput(
  child: ChildProcess,
  opts: SpawnCliOptions,
  { exited, terminate }: Pick<CliProcessHandle, "exited" | "terminate">
): { output: Promise<CliProcessOutput>; stderr: StderrTail } {
  const maxStdoutBytes = opts.maxStdoutBytes ?? CLI_STDOUT_MAX_BYTES;
  const stderr = new StderrTail();

  const output = new Promise<CliProcessOutput>((resolve, reject) => {
    let stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let tooLarge: CliOutputTooLargeError | undefined;
    let stdinFailed = false;

    // Node leaves the streams out when the process is out of file descriptors;
    // the `error` event then rejects the call.
    child.stdout?.on("data", (chunk: Buffer) => {
      // Still read after the cap: a CLI that blocks on a full pipe stops late.
      if (tooLarge) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes <= maxStdoutBytes) {
        stdoutChunks.push(chunk);
        return;
      }
      const error = new CliOutputTooLargeError(maxStdoutBytes);
      tooLarge = error;
      stdoutChunks = [];
      terminate("output_too_large");
      // Not on `close`: a tool that ignores SIGTERM can hold stdout open.
      void exited.then(() => reject(error));
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stderr?.once("end", () => stderr.finish());

    child.on("error", reject);
    child.once("close", (code, signal) => {
      stderr.finish();
      if (tooLarge) return;
      const stderrTail = stderr.snapshot();
      if (stdinFailed) {
        // The caller already has the stdin error, which does not say why the
        // CLI stopped reading. Its stderr often does.
        log.warn("[CLI] the CLI did not read its whole input", {
          code,
          signal,
          stderr: stderrTail.slice(0, 500),
        });
        return;
      }
      resolve({ code, signal, stdout: Buffer.concat(stdoutChunks).toString("utf-8"), stderrTail });
    });

    // Without a listener, a write to a CLI that closed its stdin is an
    // uncaughtException that ends the worker.
    child.stdin?.on("error", (error) => {
      // The kill past the cap also breaks the write; the cap is the reason.
      if (tooLarge) return;
      stdinFailed = true;
      reject(error);
      // Without its whole input the CLI has nothing to answer.
      terminate("stdin");
    });
    if (opts.stdin !== undefined) {
      // Even a zero-byte write can get EPIPE if the command already exited.
      if (opts.stdin.length > 0) child.stdin?.write(opts.stdin);
      child.stdin?.end();
    }
  });

  // A caller that only waits for `exited` must not get an unhandledRejection.
  // Whoever awaits `output` still gets the rejection.
  output.catch(() => {});
  return { output, stderr };
}

export function spawnCliProcess(
  command: string,
  args: string[],
  opts: SpawnCliOptions
): CliProcessHandle {
  const child: ChildProcess = spawn(command, args, {
    cwd: opts.cwd,
    env: opts.env,
    // Own process group (setsid), so one kill(-pid) reaches every process.
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  installExitHook();

  const pid = child.pid;
  // Tells this handle's group apart from a later CLI that got the same pid.
  const owner = Symbol("cli-process-group");
  const { groups } = groupState();
  if (pid !== undefined) groups.set(pid, owner);
  const ownsGroup = (): boolean => pid !== undefined && groups.get(pid) === owner;

  const releaseGroup = () => {
    if (pid !== undefined && ownsGroup()) groups.delete(pid);
  };
  let hasExited = false;
  let stop: CliProcessHandle["stop"];
  let settleExited: (result: ExitResult) => void = () => {};

  const exited = new Promise<ExitResult>((resolve) => {
    settleExited = resolve;
  });

  const settle = (result: ExitResult) => {
    if (hasExited) return;
    hasExited = true;
    settleExited(result);
  };

  child.once("exit", (code, signal) => settle({ code, signal }));
  child.once("close", (code, signal) => settle({ code, signal }));
  // A spawn that fails (ENOENT, EACCES) emits `error` and never `exit`.
  // An `error` from a running child (a failed kill) is no exit.
  child.on("error", () => {
    if (child.pid === undefined) settle({ code: null, signal: null });
  });

  const send = (signal: NodeJS.Signals) => {
    if (pid !== undefined) {
      if (ownsGroup()) signalGroup(pid, signal);
    } else if (!hasExited) {
      child.kill(signal);
    }
  };

  let killTimer: NodeJS.Timeout | undefined;
  let warningTimer: NodeJS.Timeout | undefined;
  let overdue = false;
  const finished = exited.then(async () => {
    // Signal 0 checks the group, including children with no open pipes. After
    // SIGKILL we still wait. A failed kill or an uninterruptible write cannot
    // safely be turned into a release by a timer. Container init reaps orphans.
    while (pid !== undefined && (!groups.has(pid) || ownsGroup()) && groupExists(pid)) {
      await new Promise<void>((resolve) => setTimeout(resolve, overdue ? 1_000 : stop ? 25 : 100));
    }
    clearTimeout(killTimer);
    clearTimeout(warningTimer);
    releaseGroup();
  });

  const terminate = (reason: CliStopReason = "terminate") => {
    if (stop) return;
    stop = { reason, done: finished };
    if (pid === undefined ? hasExited : !ownsGroup()) return;
    killTimer = setTimeout(() => {
      send("SIGKILL");
      warningTimer = setTimeout(() => {
        overdue = true;
        log.warn("[CLI] Still waiting for the process group after SIGKILL", { pid });
      }, 1_000);
    }, CLI_KILL_GRACE_MS);
    send("SIGTERM");
  };

  const { output, stderr } = collectOutput(child, opts, { exited, terminate });

  return {
    child,
    exited,
    finished,
    terminate,
    output,
    get stderrTail() {
      return stderr.snapshot();
    },
    get stop() {
      return stop;
    },
  };
}

function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !hasErrnoCode(error, "ESRCH");
  }
}

function hasErrnoCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string" &&
    codes.includes((error as { code: string }).code)
  );
}

// @vitest-environment node
import { EventEmitter } from "events";
import { homedir } from "os";
import { delimiter, join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

/**
 * The spawn helper both audit CLIs start through. The CLI runs inside the
 * audited repo, which is untrusted input: its env is an allowlist, and a cancel
 * or a timeout must end the whole process group, also when the CLI ignores
 * SIGTERM.
 */

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("child_process", async (importActual) => {
  const actual = await importActual<typeof import("child_process")>();
  return { ...actual, default: { ...actual, spawn: spawnMock }, spawn: spawnMock };
});

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { CLI_KILL_GRACE_MS } from "@/lib/audit/cancellation";
import {
  buildCliEnv,
  CLI_STDERR_TAIL_CHARS,
  CLI_STDOUT_MAX_BYTES,
  CliOutputTooLargeError,
  killCliGroupsOnSignals,
  killLiveCliProcessGroups,
  spawnCliProcess,
  type SpawnCliOptions,
} from "@/lib/audit/cli-process";
import { log } from "@/lib/logger";

type FakeChild = EventEmitter & {
  pid: number | undefined;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
};

// Above every real pid range (Linux caps pids at 2^22, macOS at 99 999), so a
// group signal that escaped the spy could only fail with ESRCH.
let nextPid = 9_000_001;
const children: FakeChild[] = [];

// `null` = a spawn that failed: no pid. (An explicit `undefined` would take
// the default.)
function makeChild(pid: number | null = nextPid++): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid ?? undefined;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.killed = false;
  // Node marks the child killed as soon as one signal is delivered.
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  children.push(child);
  return child;
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`kill ${code}`), { code });
}

let groupKill: MockInstance<typeof process.kill>;
const exitHooks: Array<() => void> = [];

beforeEach(() => {
  vi.clearAllMocks();
  groupKill = vi.spyOn(process, "kill").mockImplementation(() => true);
  // Keep the helper's exit hook out of the test runner's own process.
  const realOnce = process.once.bind(process);
  vi.spyOn(process, "once").mockImplementation(((
    event: string | symbol,
    listener: (...args: unknown[]) => void
  ) => {
    if (event === "exit") {
      exitHooks.push(listener as () => void);
      return process;
    }
    return realOnce(event, listener);
  }) as typeof process.once);
});

afterEach(() => {
  // Every fake child exits, so no pid stays in the live-group registry. A
  // terminated child keeps its group there until its escalation fires.
  for (const child of children.splice(0)) {
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  }
  if (vi.isFakeTimers()) vi.runOnlyPendingTimers();
  exitHooks.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("buildCliEnv", () => {
  const PARENT_SECRETS = {
    DATABASE_URL: "postgresql://app:hunter2@db:5432/app",
    AUTH_SECRET: "auth-secret-from-the-parent-at-least-32-chars",
    OPENROUTER_API_KEY: "sk-or-parent-key",
  };

  beforeEach(() => {
    for (const [name, value] of Object.entries(PARENT_SECRETS)) vi.stubEnv(name, value);
  });

  it.each(["claude", "codex", "graph"] as const)(
    "(a) leaves the worker's secrets out of the %s env",
    (kind) => {
      const env = buildCliEnv(kind);

      for (const name of Object.keys(PARENT_SECRETS)) {
        expect(env).not.toHaveProperty(name);
      }
      expect(JSON.stringify(env)).not.toContain("hunter2");
    }
  );

  it.each(["claude", "codex"] as const)(
    "keeps the base variables the %s CLI needs to log in",
    (kind) => {
      vi.stubEnv("PATH", "/usr/local/bin:/usr/bin:/bin");
      vi.stubEnv("HOME", "/home/operator");
      vi.stubEnv("USER", "operator");
      vi.stubEnv("HTTPS_PROXY", "http://proxy:3128");
      vi.stubEnv("no_proxy", "localhost");

      const env = buildCliEnv(kind);

      expect(env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(env.HOME).toBe("/home/operator");
      expect(env.USER).toBe("operator");
      expect(env.HTTPS_PROXY).toBe("http://proxy:3128");
      expect(env.no_proxy).toBe("localhost");
    }
  );

  it("(b) blanks ANTHROPIC_API_KEY for claude, even when the parent has one", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-instance-key");

    expect(buildCliEnv("claude").ANTHROPIC_API_KEY).toBe("");
    expect(buildCliEnv("codex")).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("passes CLAUDE_CONFIG_DIR to claude only when the app config sets it", () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/var/lib/vibeaudit/claude");
    expect(buildCliEnv("claude").CLAUDE_CONFIG_DIR).toBe("/var/lib/vibeaudit/claude");
    expect(buildCliEnv("codex")).not.toHaveProperty("CLAUDE_CONFIG_DIR");

    // Empty means the CLI's own default login.
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    expect(buildCliEnv("claude")).not.toHaveProperty("CLAUDE_CONFIG_DIR");
  });

  it("passes CODEX_HOME to codex only when the app config sets it", () => {
    vi.stubEnv("CODEX_HOME", "/var/lib/vibeaudit/codex");
    expect(buildCliEnv("codex").CODEX_HOME).toBe("/var/lib/vibeaudit/codex");
    expect(buildCliEnv("claude")).not.toHaveProperty("CODEX_HOME");

    vi.stubEnv("CODEX_HOME", "");
    expect(buildCliEnv("codex")).not.toHaveProperty("CODEX_HOME");
  });

  it("passes each CLI its own extra variables, and only those", () => {
    vi.stubEnv("USE_BUILTIN_RIPGREP", "0");
    vi.stubEnv("DISABLE_AUTOUPDATER", "1");
    vi.stubEnv("CODEX_CA_CERTIFICATE", "/etc/ssl/corp.pem");

    const claude = buildCliEnv("claude");
    expect(claude.USE_BUILTIN_RIPGREP).toBe("0");
    expect(claude.DISABLE_AUTOUPDATER).toBe("1");
    expect(claude).not.toHaveProperty("CODEX_CA_CERTIFICATE");

    const codex = buildCliEnv("codex");
    expect(codex.CODEX_CA_CERTIFICATE).toBe("/etc/ssl/corp.pem");
    expect(codex).not.toHaveProperty("USE_BUILTIN_RIPGREP");
  });

  it("(c) adds a passthrough name only when the parent sets it", () => {
    vi.stubEnv("AUDIT_CLI_ENV_PASSTHROUGH", "AWS_REGION, CLAUDE_CODE_USE_BEDROCK");
    vi.stubEnv("AWS_REGION", "eu-west-1");
    const saved = process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    try {
      for (const kind of ["claude", "codex"] as const) {
        const env = buildCliEnv(kind);
        expect(env.AWS_REGION).toBe("eu-west-1");
        expect(env).not.toHaveProperty("CLAUDE_CODE_USE_BEDROCK");
      }
    } finally {
      if (saved !== undefined) process.env.CLAUDE_CODE_USE_BEDROCK = saved;
    }
  });

  it("drops a variable outside the allowlist and the passthrough", () => {
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "aws-secret");

    expect(buildCliEnv("claude")).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
  });

  it("gives the graph indexer the base names, ~/.local/bin on PATH and the passthrough", () => {
    vi.stubEnv("PATH", "/usr/local/bin:/usr/bin");
    vi.stubEnv("USER", "operator");
    vi.stubEnv("LANG", "en_US.UTF-8");
    vi.stubEnv("AUDIT_CLI_ENV_PASSTHROUGH", "CRG_WORKERS, PATH");
    vi.stubEnv("CRG_WORKERS", "4");

    const env = buildCliEnv("graph");

    expect(env.PATH).toBe([join(homedir(), ".local", "bin"), "/usr/local/bin:/usr/bin"].join(delimiter));
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.USER).toBe("operator");
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.CRG_WORKERS).toBe("4");
  });

  it("gives the graph indexer no login variable of Claude or Codex", () => {
    const LOGIN = {
      ANTHROPIC_API_KEY: "sk-ant-instance-key",
      CLAUDE_CONFIG_DIR: "/var/lib/vibeaudit/claude",
      CODEX_HOME: "/var/lib/vibeaudit/codex",
      USE_BUILTIN_RIPGREP: "0",
      DISABLE_AUTOUPDATER: "1",
      CODEX_CA_CERTIFICATE: "/etc/ssl/corp.pem",
    };
    for (const [name, value] of Object.entries(LOGIN)) vi.stubEnv(name, value);

    const env = buildCliEnv("graph");

    // Not vacuous: the env is built, only these names are missing.
    expect(env.PATH).toBeTruthy();
    for (const name of Object.keys(LOGIN)) expect(env).not.toHaveProperty(name);
  });
});

describe("spawnCliProcess", () => {
  it("(h) spawns the CLI as the leader of its own process group, with piped stdio", () => {
    const child = makeChild();
    spawnMock.mockReturnValue(child);

    const handle = spawnCliProcess("claude", ["-p", "-"], {
      cwd: "/repo",
      env: { PATH: "/usr/bin" } as unknown as NodeJS.ProcessEnv,
    });

    expect(spawnMock).toHaveBeenCalledWith(
      "claude",
      ["-p", "-"],
      expect.objectContaining({
        cwd: "/repo",
        env: { PATH: "/usr/bin" },
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    );
    expect(handle.child).toBe(child);
  });

  it("resolves exited on the first exit event", async () => {
    const child = makeChild();
    spawnMock.mockReturnValue(child);
    const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });

    child.emit("exit", 0, null);
    child.emit("exit", 1, null);

    await expect(handle.exited).resolves.toEqual({ code: 0, signal: null });
  });

  it("resolves exited with nulls when the spawn fails without a pid", async () => {
    const child = makeChild(null);
    spawnMock.mockReturnValue(child);
    const handle = spawnCliProcess("missing-cli", [], {
      cwd: "/repo",
      env: {} as NodeJS.ProcessEnv,
    });

    child.emit("error", errnoError("ENOENT"));

    await expect(handle.exited).resolves.toEqual({ code: null, signal: null });
  });

  describe("terminate()", () => {
    it("(d) sends SIGTERM to the group, then SIGKILL after the grace period without an exit", () => {
      vi.useFakeTimers();
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
      const pid = child.pid as number;

      handle.terminate();
      // The regression: the first signal sets `killed`, and the old ladder read it.
      child.killed = true;

      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGTERM");
      expect(groupKill).not.toHaveBeenCalledWith(-pid, "SIGKILL");

      vi.advanceTimersByTime(CLI_KILL_GRACE_MS - 1);
      expect(groupKill).not.toHaveBeenCalledWith(-pid, "SIGKILL");

      vi.advanceTimersByTime(1);
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGKILL");
      expect(child.kill).not.toHaveBeenCalled();
    });

    it("(e) still sends SIGKILL to the group at the end of the grace period when the CLI exits within it", async () => {
      vi.useFakeTimers();
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
      const pid = child.pid as number;

      handle.terminate();
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS / 2);
      child.emit("exit", null, "SIGTERM");

      // The caller learns of the exit at once; the group waits for the grace.
      await expect(handle.exited).resolves.toEqual({ code: null, signal: "SIGTERM" });
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGTERM");
      expect(groupKill).not.toHaveBeenCalledWith(-pid, "SIGKILL");

      // A tool the CLI forked can ignore SIGTERM and outlive the CLI.
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS / 2);
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGKILL");
      expect(child.kill).not.toHaveBeenCalled();
    });

    it("keeps the group of a CLI that exited after terminate() for the exit hook, until the escalation", () => {
      vi.useFakeTimers();
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
      const pid = child.pid as number;

      handle.terminate();
      child.emit("exit", null, "SIGTERM");
      // The worker exits within the grace period: the exit hook runs this.
      killLiveCliProcessGroups();
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGKILL");

      // The registry is empty now: the escalation sends no second SIGKILL.
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);
      const kills = groupKill.mock.calls.filter(([target, signal]) => target === -pid && signal === "SIGKILL");
      expect(kills).toHaveLength(1);
    });

    it("skips the escalation when a later CLI got the same pid", () => {
      vi.useFakeTimers();
      const first = makeChild();
      spawnMock.mockReturnValueOnce(first);
      const old = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
      const pid = first.pid as number;

      old.terminate();
      first.emit("exit", null, "SIGTERM");
      // The old group is gone, and the kernel hands its pid to the next CLI.
      const second = makeChild(pid);
      spawnMock.mockReturnValueOnce(second);
      spawnCliProcess("codex", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });

      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);
      expect(groupKill).not.toHaveBeenCalledWith(-pid, "SIGKILL");

      // The new CLI still owns its group.
      killLiveCliProcessGroups();
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGKILL");
    });

    it("(f) tolerates ESRCH on both signals: the group is already gone", () => {
      vi.useFakeTimers();
      groupKill.mockImplementation(() => {
        throw errnoError("ESRCH");
      });
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });

      expect(() => handle.terminate()).not.toThrow();
      expect(() => vi.advanceTimersByTime(CLI_KILL_GRACE_MS)).not.toThrow();

      expect(groupKill).toHaveBeenCalledTimes(2);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it("logs a signal failure other than ESRCH, and still escalates", () => {
      vi.useFakeTimers();
      groupKill.mockImplementation(() => {
        throw errnoError("EPERM");
      });
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
      const pid = child.pid as number;

      expect(() => handle.terminate()).not.toThrow();
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);

      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGKILL");
      expect(log.warn).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ pid, signal: "SIGTERM", error: "kill EPERM" })
      );
    });

    it("(g) does nothing on a second call", () => {
      vi.useFakeTimers();
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
      const pid = child.pid as number;

      handle.terminate();
      handle.terminate();
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);
      handle.terminate();
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);

      const sent = groupKill.mock.calls.filter(([target]) => target === -pid);
      expect(sent).toEqual([
        [-pid, "SIGTERM"],
        [-pid, "SIGKILL"],
      ]);
    });

    it("keeps the group after failed SIGKILL until the kernel reports it gone", async () => {
      vi.useFakeTimers();
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
      let released = false;
      void handle.finished.then(() => { released = true; });
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      await handle.exited;
      groupKill.mockImplementation((_pid, signal) => {
        if (signal === "SIGKILL") throw errnoError("EPERM");
        return true;
      });
      handle.terminate();
      await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS + 2_000);
      expect(released).toBe(false);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("Still waiting"), { pid: child.pid });
      groupKill.mockImplementation(() => { throw errnoError("ESRCH"); });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(released).toBe(true);
    });

    it("sends nothing after the child's group disappears", async () => {
      vi.useFakeTimers();
      const child = makeChild();
      spawnMock.mockReturnValue(child);
      const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });

      groupKill.mockImplementation(() => { throw errnoError("ESRCH"); });
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      await handle.finished;
      groupKill.mockClear();
      handle.terminate();
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);

      expect(groupKill).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    });

    it("falls back to the child's own kill when there is no pid", () => {
      vi.useFakeTimers();
      const child = makeChild(null);
      spawnMock.mockReturnValue(child);
      const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });

      handle.terminate();
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(groupKill).not.toHaveBeenCalled();
    });
  });

  it("kills every live process group when the process exits", async () => {
    // A fresh process: no registry and no hook yet. The hook is installed
    // once, on the first spawn.
    delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("vibeaudit.cli-process-groups")];
    vi.resetModules();
    const fresh = await import("@/lib/audit/cli-process");
    const alive = makeChild();
    const done = makeChild();
    spawnMock.mockReturnValueOnce(alive).mockReturnValueOnce(done);

    fresh.spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
    const completed = fresh.spawnCliProcess("codex", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
    groupKill.mockImplementation((pid) => {
      if (pid === -(done.pid as number)) throw errnoError("ESRCH");
      return true;
    });
    done.emit("exit", 0, null);
    done.emit("close", 0, null);
    await completed.finished;

    expect(exitHooks).toHaveLength(1);
    exitHooks[0]();

    expect(groupKill).toHaveBeenCalledWith(-(alive.pid as number), "SIGKILL");
    expect(groupKill).not.toHaveBeenCalledWith(-(done.pid as number), "SIGKILL");
  });

  it("shares one registry across module copies, as next dev loads one per bundle", async () => {
    const child = makeChild();
    spawnMock.mockReturnValue(child);
    spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });

    vi.resetModules();
    const otherBundle = await import("@/lib/audit/cli-process");
    otherBundle.killLiveCliProcessGroups();

    expect(groupKill).toHaveBeenCalledWith(-(child.pid as number), "SIGKILL");
  });
});

/**
 * The audited repo can steer what a CLI prints, so the helper owns the output:
 * stdout has a cap, and of stderr only a masked tail stays.
 */
describe("spawnCliProcess output", () => {
  function spawnFake(opts: Partial<SpawnCliOptions> = {}) {
    const child = makeChild();
    spawnMock.mockReturnValue(child);
    const handle = spawnCliProcess("claude", [], {
      cwd: "/repo",
      env: {} as NodeJS.ProcessEnv,
      ...opts,
    });
    return { child, handle, pid: child.pid as number };
  }

  /** As a real process: `exit` first, then `close` once stdio is drained. */
  function end(child: FakeChild, code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    child.emit("exit", code, signal);
    child.emit("close", code, signal);
  }

  async function stderrTailOf(...chunks: (string | Buffer)[]): Promise<string> {
    const { child, handle } = spawnFake();
    for (const chunk of chunks) child.stderr.emit("data", Buffer.from(chunk));
    end(child, 1);
    return (await handle.output).stderrTail;
  }

  /** Runs `body` and returns what reached `uncaughtException` meanwhile. */
  async function uncaughtDuring(body: () => Promise<void>): Promise<unknown[]> {
    const uncaught: unknown[] = [];
    const listener = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", listener);
    try {
      await body();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.removeListener("uncaughtException", listener);
    }
    return uncaught;
  }

  async function useRealSpawn(): Promise<void> {
    const actual = await vi.importActual<typeof import("child_process")>("child_process");
    spawnMock.mockImplementation(actual.spawn);
    groupKill.mockRestore();
  }

  it("resolves with the exit, the whole stdout and the stderr once stdio has closed", async () => {
    const { child, handle } = spawnFake();

    child.stdout.emit("data", Buffer.from("first "));
    child.stderr.emit("data", Buffer.from("a warning\n"));
    child.emit("exit", 3, null);
    // Data that was still in the pipe when the CLI exited.
    child.stdout.emit("data", Buffer.from("second"));
    child.emit("close", 3, null);

    await expect(handle.output).resolves.toEqual({
      code: 3,
      signal: null,
      stdout: "first second",
      stderrTail: "a warning\n",
    });
  });

  it("closes an empty stdin without a write that can mask an early exit with EPIPE", async () => {
    const child = makeChild();
    child.stdin.write.mockImplementation(() => child.stdin.emit("error", errnoError("EPIPE")));
    spawnMock.mockReturnValue(child);
    const handle = spawnCliProcess("false", [], { cwd: "/repo", env: { NODE_ENV: "test" }, stdin: "" });
    end(child, 1);

    await expect(handle.output).resolves.toMatchObject({ code: 1 });
    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(handle.stop).toBeUndefined();
  });

  it("writes the given stdin and ends it, and leaves stdin to the caller without one", () => {
    const withInput = spawnFake({ stdin: "the prompt" });
    expect(withInput.child.stdin.write).toHaveBeenCalledWith("the prompt");
    expect(withInput.child.stdin.end).toHaveBeenCalledTimes(1);

    const withoutInput = spawnFake();
    expect(withoutInput.child.stdin.write).not.toHaveBeenCalled();
    expect(withoutInput.child.stdin.end).not.toHaveBeenCalled();
  });

  describe("the stdout cap", () => {
    it("is 32 MiB by default, with a public message that names the limit and no path", () => {
      expect(CLI_STDOUT_MAX_BYTES).toBe(32 * 1024 * 1024);

      const error = new CliOutputTooLargeError(CLI_STDOUT_MAX_BYTES);
      expect(error.code).toBe("output_too_large");
      expect(error.publicMessage).toBe("The CLI produced more output than the limit (32 MiB).");
    });

    it("keeps an output of exactly the cap", async () => {
      const { child, handle } = spawnFake({ maxStdoutBytes: 10 });

      child.stdout.emit("data", Buffer.from("0123456789"));
      end(child);

      expect((await handle.output).stdout).toBe("0123456789");
      expect(groupKill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    });

    it("past the cap, ends the group and rejects with output_too_large after the exit", async () => {
      vi.useFakeTimers();
      const { child, handle, pid } = spawnFake({ maxStdoutBytes: 10 });
      let settled = false;
      const outcome = handle.output
        .then(
          () => "resolved",
          (error: unknown) => error
        )
        .finally(() => {
          settled = true;
        });

      child.stdout.emit("data", Buffer.from("0123456789"));
      expect(groupKill).not.toHaveBeenCalled();
      child.stdout.emit("data", Buffer.from("x"));
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGTERM");

      // More output while the CLI is stopping changes nothing.
      child.stdout.emit("data", Buffer.from("y".repeat(50)));
      await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS);
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGKILL");
      expect(settled).toBe(false);

      end(child, null, "SIGKILL");
      const error = await outcome;
      expect(error).toBeInstanceOf(CliOutputTooLargeError);
      expect(error).toMatchObject({ code: "output_too_large" });
    });

    it("keeps the cap as the reason when the kill also breaks the stdin write", async () => {
      vi.useFakeTimers();
      const { child, handle } = spawnFake({ maxStdoutBytes: 1, stdin: "a long prompt" });

      child.stdout.emit("data", Buffer.from("xx"));
      child.stdin.emit("error", errnoError("EPIPE"));
      end(child, null, "SIGTERM");

      await expect(handle.output).rejects.toBeInstanceOf(CliOutputTooLargeError);
    });

    it("stops a writer that crosses the cap after the leader exits", async () => {
      vi.useFakeTimers();
      const { child, handle, pid } = spawnFake({ maxStdoutBytes: 1 });
      child.emit("exit", 0, null);
      await handle.exited;
      child.stdout.emit("data", Buffer.from("xx"));
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGTERM");
      child.emit("close", 0, null);
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGKILL");
      await expect(handle.output).rejects.toBeInstanceOf(CliOutputTooLargeError);
    });

    it("never signals a replacement group when old stdio drains late", async () => {
      vi.useFakeTimers();
      const { child, handle, pid } = spawnFake({ maxStdoutBytes: 1 });
      child.emit("exit", 0, null);
      spawnMock.mockReturnValueOnce(makeChild(pid));
      spawnCliProcess("codex", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
      child.stdout.emit("data", Buffer.from("xx"));
      child.emit("close", 0, null);
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);
      await expect(handle.output).rejects.toBeInstanceOf(CliOutputTooLargeError);
      expect(groupKill).not.toHaveBeenCalled();
      killLiveCliProcessGroups();
      expect(groupKill).toHaveBeenCalledWith(-pid, "SIGKILL");
    });

    it("drops a vanished group while inherited pipes are still open", async () => {
      vi.useFakeTimers();
      const { child, handle, pid } = spawnFake();
      groupKill.mockImplementation(() => {
        throw errnoError("ESRCH");
      });
      child.emit("exit", 0, null);
      await handle.exited;
      // A process outside the group held stdout long enough for a foreign
      // group to reuse this pid. Neither signal may reach its new owner.
      groupKill.mockImplementation(() => true);
      handle.terminate();
      vi.advanceTimersByTime(CLI_KILL_GRACE_MS);
      expect(groupKill).not.toHaveBeenCalledWith(-pid, "SIGTERM");
      expect(groupKill).not.toHaveBeenCalledWith(-pid, "SIGKILL");
    });
  });

  describe("stdin and spawn errors", () => {
    it("rejects with the error of a CLI that closes stdin before the write, with no uncaughtException", async () => {
      await useRealSpawn();

      const uncaught = await uncaughtDuring(async () => {
        const handle = spawnCliProcess("sh", ["-c", "exec 0<&-; exec sleep 30"], {
          cwd: "/",
          env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
          // More than any pipe buffer holds: the write is still waiting when
          // the CLI closes its end.
          stdin: "p".repeat(4 * 1024 * 1024),
        });
        try {
          await expect(handle.output).rejects.toMatchObject({ code: "EPIPE" });
          // The call is over, so the CLI must not go on without its prompt.
          await expect(handle.exited).resolves.toEqual({ code: null, signal: "SIGTERM" });
          // The log line comes on `close`, after the exit. Wait for it here, or
          // it lands in the next test.
          await vi.waitFor(() => expect(log.warn).toHaveBeenCalledTimes(1));
        } finally {
          handle.terminate();
        }
      });

      expect(uncaught).toEqual([]);
    });

    it("logs the masked stderr of a CLI that quit before it read its input", async () => {
      const { child, handle } = spawnFake({ stdin: "a long prompt" });

      child.stderr.emit("data", Buffer.from("not logged in, key sk-test1234567890\n"));
      child.stdin.emit("error", errnoError("EPIPE"));
      end(child, 1);

      await expect(handle.output).rejects.toMatchObject({ code: "EPIPE" });
      expect(log.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ code: 1, stderr: "not logged in, key sk-***REDACTED***\n" })
      );
    });

    it("rejects with the spawn error of a missing binary, not with the broken stdin", async () => {
      await useRealSpawn();

      const uncaught = await uncaughtDuring(async () => {
        const handle = spawnCliProcess("/nonexistent/vibeaudit-cli", [], {
          cwd: "/",
          env: {} as NodeJS.ProcessEnv,
          stdin: "p".repeat(1024 * 1024),
        });
        await expect(handle.output).rejects.toMatchObject({ code: "ENOENT" });
        await expect(handle.exited).resolves.toEqual({ code: null, signal: null });
      });

      expect(uncaught).toEqual([]);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it("leaves no unhandledRejection to a caller that only waits for the exit", async () => {
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", listener);
      try {
        const { child, handle } = spawnFake({ stdin: "a long prompt" });
        child.stdin.emit("error", errnoError("EPIPE"));
        end(child, 1);
        await handle.exited;
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.removeListener("unhandledRejection", listener);
      }

      expect(unhandled).toEqual([]);
    });
  });

  describe("the stderr tail", () => {
    it("masks a key that is split between two chunks", async () => {
      const tail = await stderrTailOf("request failed for sk-test12", "34567890abcdef (401)\n");

      expect(tail).toBe("request failed for sk-***REDACTED*** (401)\n");
    });

    it("masks a bearer token on the line after its label, also past a blank line", async () => {
      const tail = await stderrTailOf("Authorization: Bearer\n", "\n", "  abcdef123456 sent\nnext line\n");

      expect(tail).toBe("Authorization: Bearer\n\n  ***REDACTED*** sent\nnext line\n");
    });

    it("masks both a carried Bearer token and the token labeled on the new line", async () => {
      const tail = await stderrTailOf("Bearer\n\n  Be", "arer private.value sent");
      expect(tail).toBe("Bearer\n\n  ***REDACTED*** ***REDACTED*** sent");
    });

    it("exposes only complete, masked lines until stderr ends, even after stdout overflow", async () => {
      const { child, handle } = spawnFake({ maxStdoutBytes: 1 });
      child.stderr.emit("data", Buffer.from('Key sk-testing\nTOKEN="first'));
      child.stdout.emit("data", Buffer.from("xx"));
      child.emit("exit", 0, null);
      await expect(handle.output).rejects.toBeInstanceOf(CliOutputTooLargeError);
      expect(handle.stderrTail).toBe("Key sk-***REDACTED***\n[stderr line dropped]");
      child.stderr.emit("data", Buffer.from(' second"'));
      child.stderr.emit("end");
      expect(handle.stderrTail).toBe('Key sk-***REDACTED***\nTOKEN="***REDACTED***"');
    });

    it("keeps a character whose bytes are split between two chunks", async () => {
      const bytes = Buffer.from("résumé not found\n");

      expect(await stderrTailOf(bytes.subarray(0, 2), bytes.subarray(2))).toBe("résumé not found\n");
    });

    it("keeps the last line when it has no newline", async () => {
      expect(await stderrTailOf("first\nfatal: sk-test1234567890")).toBe(
        "first\nfatal: sk-***REDACTED***"
      );
    });

    it("drops whole the line with a key on the edge of the 64 KiB window", async () => {
      expect(CLI_STDERR_TAIL_CHARS).toBe(64 * 1024);
      const key = `sk-ant-${"K".repeat(60)}`;
      const keyLine = `auth failed for ${key} (request 1)\n`;
      // The window, counted from the end, starts 30 characters before the end
      // of the key: a cut of the raw text would keep half of it.
      const afterKey = 30 + " (request 1)\n".length;
      const line = `${"y".repeat(99)}\n`;
      const rest = CLI_STDERR_TAIL_CHARS - afterKey;
      const after = line.repeat(Math.floor(rest / 100)) + `${"z".repeat((rest % 100) - 1)}\n`;
      const raw = line.repeat(50) + keyLine + after;
      expect(raw.slice(-CLI_STDERR_TAIL_CHARS).startsWith("K".repeat(30))).toBe(true);

      const tail = await stderrTailOf(raw);

      expect(tail).not.toContain("KK");
      // The cut is at a line start: the tail is exactly the lines after the key.
      expect(tail).toBe(after);
    });

    it("drops whole a line past 16 KiB with no newline, and leaves a marker", async () => {
      // The limit falls inside the key.
      const long = `${"x".repeat(16 * 1024 - 11)} sk-${"K".repeat(200)}`;

      expect(await stderrTailOf("before\n", long.slice(0, 9_000), long.slice(9_000))).toBe(
        "before\n[stderr line dropped]"
      );
      expect(await stderrTailOf("before\n", long, "KKKK more", " and more\nafter\n")).toBe(
        "before\n[stderr line dropped]\nafter\n"
      );
    });

    it("counts line bytes across split UTF-8 characters, but counts tail characters", async () => {
      const atLimit = "界".repeat(5_461) + "a";
      const overLimit = Buffer.from("界".repeat(5_462));
      const before = (atLimit + "\n").repeat(4);
      const tail = await stderrTailOf(
        before,
        overLimit.subarray(0, 4_000),
        overLimit.subarray(4_000, 16_384),
        overLimit.subarray(16_384)
      );
      expect(tail.endsWith("[stderr line dropped]")).toBe(true);
      expect(tail).toBe(before + "[stderr line dropped]");
    });

    it("masks the token after a Bearer label that ends a dropped line", async () => {
      const long = `${"x".repeat(17 * 1024)} Bea`;

      expect(await stderrTailOf(long, "rer  \nabcdef123456 sent\n")).toBe(
        "[stderr line dropped]\n***REDACTED*** sent\n"
      );
    });

    it("keeps the word boundary before Bearer across chunks of a dropped line", async () => {
      const long = "x".repeat(17 * 1024);
      for (const chunks of [[long + " ", "Bearer"], [long, "\t", "Be", "arer"]]) {
        expect(await stderrTailOf(...chunks, " ".repeat(20_000), "\nabc123 sent\n")).toBe(
          "[stderr line dropped]\n***REDACTED*** sent\n"
        );
      }
      expect(await stderrTailOf(long, "Bearer\nnotAToken\n")).toBe(
        "[stderr line dropped]\nnotAToken\n"
      );
    });

    it("drops a line that the masks alone make longer than the window", async () => {
      // 8 characters in, 34 out: 16 KiB of these pass 64 KiB once masked.
      const line = "a://b@c ".repeat(2 * 1024);

      expect(await stderrTailOf(`${line}\nafter\n`)).toBe("[stderr line dropped]\nafter\n");
    });

    it("stays within the window on a long stderr of short lines", async () => {
      const chunk = `${"bearer\n".repeat(50)}${"\n".repeat(2_000)}def\nTOKEN=abc\n`;
      const chunks = Array.from({ length: 400 }, () => chunk);

      const tail = await stderrTailOf(...chunks);

      expect(tail.length).toBeLessThanOrEqual(CLI_STDERR_TAIL_CHARS);
      expect(tail.length).toBeGreaterThan(CLI_STDERR_TAIL_CHARS - 100);
      expect(tail).not.toMatch(/abc|def/);
      expect(tail.endsWith("\n***REDACTED***\nTOKEN=***REDACTED***\n")).toBe(true);
    });
  });
});

describe("killCliGroupsOnSignals", () => {
  const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  type SignalListener = (signal: NodeJS.Signals) => void;

  // The listeners stay out of the test runner's own process: a real SIGTERM
  // listener would change how the runner stops.
  const signalListeners = new Map<string | symbol, SignalListener>();
  let otherListeners: number;
  let dispose: (() => void) | undefined;

  const isStopSignal = (event: string | symbol): boolean =>
    (STOP_SIGNALS as readonly (string | symbol)[]).includes(event);

  function fire(signal: NodeJS.Signals): void {
    const listener = signalListeners.get(signal);
    if (!listener) throw new Error(`no ${signal} listener installed`);
    listener(signal);
  }

  beforeEach(() => {
    signalListeners.clear();
    // Next's own SIGINT / SIGTERM handler, which ends the server process.
    otherListeners = 1;
    const realOn = process.on.bind(process);
    vi.spyOn(process, "on").mockImplementation(((event: string | symbol, listener: SignalListener) => {
      if (!isStopSignal(event)) return realOn(event, listener);
      signalListeners.set(event, listener);
      return process;
    }) as typeof process.on);
    const realRemove = process.removeListener.bind(process);
    vi.spyOn(process, "removeListener").mockImplementation(((
      event: string | symbol,
      listener: SignalListener
    ) => {
      if (!isStopSignal(event)) return realRemove(event, listener);
      if (signalListeners.get(event) === listener) signalListeners.delete(event);
      return process;
    }) as typeof process.removeListener);
    const realCount = process.listenerCount.bind(process);
    vi.spyOn(process, "listenerCount").mockImplementation(((event: string | symbol) =>
      isStopSignal(event)
        ? (signalListeners.has(event) ? 1 : 0) + otherListeners
        : realCount(event)) as typeof process.listenerCount);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
  });

  function spawnLive(): number {
    const child = makeChild();
    spawnMock.mockReturnValue(child);
    spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
    return child.pid as number;
  }

  it.each(STOP_SIGNALS)("kills every live CLI group on %s and leaves the stop to the other listener", (signal) => {
    const pid = spawnLive();
    dispose = killCliGroupsOnSignals();

    fire(signal);

    expect(groupKill).toHaveBeenCalledWith(-pid, "SIGKILL");
    expect(groupKill).not.toHaveBeenCalledWith(process.pid, signal);
    expect(signalListeners.has(signal)).toBe(true);
  });

  it("alone on its signal, restores Node's default: removes itself and raises the signal again", () => {
    otherListeners = 0;
    const pid = spawnLive();
    dispose = killCliGroupsOnSignals();

    fire("SIGHUP");

    expect(signalListeners.has("SIGHUP")).toBe(false);
    expect(groupKill.mock.calls).toEqual([
      [-pid, "SIGKILL"],
      [process.pid, "SIGHUP"],
    ]);
  });

  it("sends no second SIGKILL from the escalation of a group it already killed", () => {
    vi.useFakeTimers();
    const child = makeChild();
    spawnMock.mockReturnValue(child);
    const handle = spawnCliProcess("claude", [], { cwd: "/repo", env: {} as NodeJS.ProcessEnv });
    const pid = child.pid as number;
    dispose = killCliGroupsOnSignals();

    handle.terminate();
    fire("SIGTERM");
    vi.advanceTimersByTime(CLI_KILL_GRACE_MS);

    const kills = groupKill.mock.calls.filter(([target, signal]) => target === -pid && signal === "SIGKILL");
    expect(kills).toHaveLength(1);
  });

  it("installs its listeners once per process, and the disposer removes them", () => {
    dispose = killCliGroupsOnSignals();
    expect(killCliGroupsOnSignals()).toBe(dispose);
    expect([...signalListeners.keys()].sort()).toEqual([...STOP_SIGNALS].sort());

    dispose();
    dispose = undefined;
    expect(signalListeners.size).toBe(0);
  });
});

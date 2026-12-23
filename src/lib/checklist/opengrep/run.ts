/**
 * The single, safe entry point to the pinned Opengrep binary.
 *
 * Everything that runs a compiled check — the compile validator, the runner,
 * rescan — goes through this module. It owns:
 *   - binary resolution and pinning (version AND sha256, see ./version.ts);
 *   - one fixed flag set, spawned with an argv array (never a shell), in a
 *     scrubbed env (`PATH`, a private `HOME`, `LANG=C.UTF-8`) and an explicit cwd;
 *   - a kill of the whole process group on timeout, abort or oversized output;
 *   - a normalized, deterministically sorted report.
 *
 * Deliberate flag choices (verified against the pinned 1.30.0 binary):
 *   - `--metrics=off` is not used: Opengrep has no metrics subsystem and rejects the
 *     flag (`unknown option '--metrics'`, exit 2). `--disable-version-check`
 *     takes its place, so no flag can make the scan phone home.
 *   - `--no-rewrite-rule-ids`: by default Opengrep prefixes every `check_id`
 *     with the rules file's directory (cwd-relative, sanitized, symlink-
 *     sensitive). Turning the rewrite off makes `check_id` the YAML `id`
 *     verbatim — the robust way to get `ruleId` exactly as written.
 *   - `spawn` with `detached: true` instead of `execFile`: `execFile` does not
 *     forward `detached`, so it cannot put Opengrep in its own process group,
 *     and a group kill is the only way to reach Opengrep's worker processes.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants as fsConstants,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fs,
  readdirSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

import { AuditCanceledError } from "@/lib/audit/cancellation";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";

import {
  OPENGREP_SHA256,
  OPENGREP_VERSION,
  type OpengrepPlatform,
} from "./version";

// ---------------------------------------------------------------------------
// Public contract — later code binds to these shapes.
// ---------------------------------------------------------------------------

export type OpengrepMatch = {
  /** The rule `id` exactly as written in the YAML. */
  ruleId: string;
  /** As Opengrep reports it: relative to `cwd` unless the target was absolute. */
  path: string;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  /** The matched source lines. Client code: redact before any DB write. */
  lines: string;
  /** `$X` → `extra.metavars[$X].abstract_content`. */
  metavars: Record<string, string>;
};

export type OpengrepScanOptions = {
  cwd: string;
  rulesPath: string;
  /** Omit to scan the whole `cwd`. Given, ONLY these paths are scanned. */
  targets?: string[];
  /** Whole-process timeout. Default 15 min. */
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type OpengrepReportedError = {
  path: string | null;
  ruleId: string | null;
  type: string;
  message: string;
};

export type OpengrepScanOutput = {
  version: string;
  matches: OpengrepMatch[];
  scannedPaths: string[];
  errors: OpengrepReportedError[];
};

export type VerifiedOpengrepBinary = {
  version: string;
  sha256: string;
  path: string;
};

export const OPENGREP_SYSTEM_PATH = "/usr/local/bin/opengrep";
export const OPENGREP_DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
export const OPENGREP_MAX_OUTPUT_BYTES = 20 * 1024 * 1024;

const INSTALL_HINT = "Run `bash scripts/checklist/install-opengrep.sh`.";
// The first `--version` in a fresh HOME unpacks ~250 MB of runtime (and macOS
// Gatekeeper scans a new binary once), so it gets far more than a warm call.
const VERSION_TIMEOUT_MS = 2 * 60 * 1000;
const VALIDATE_TIMEOUT_MS = 2 * 60 * 1000;
const STDERR_TAIL_CHARS = 16 * 1024;
const FALLBACK_PATH = "/usr/local/bin:/usr/bin:/bin";

/** Fixed flags of every scan. `--config <rulesPath> [-- targets…]` follow. */
const SCAN_FLAGS: readonly string[] = [
  "scan",
  "--json",
  "--disable-version-check",
  "--no-rewrite-rule-ids",
  "--disable-nosem",
  // Our walker picks the files. Without this, Opengrep also applies the ignore
  // rules of any git repo enclosing the scan dir — trial copies under a
  // gitignored CLONE_BASE_DIR then scan 0 files.
  "--no-git-ignore",
  "--timeout",
  "30",
  "--timeout-threshold",
  "3",
  "--max-memory",
  "2048",
  "--max-target-bytes",
  "5000000",
  "--jobs",
  "2",
];

const VALIDATE_FLAGS: readonly string[] = [
  "scan",
  "--validate",
  "--json",
  "--disable-version-check",
  "--no-rewrite-rule-ids",
];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Binary missing, not runnable, unsupported platform, or not the pinned build. */
export class OpengrepBinaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpengrepBinaryError";
  }
}

export class OpengrepOutputTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`Opengrep JSON output exceeded ${limitBytes} bytes; the process group was killed`);
    this.name = "OpengrepOutputTooLargeError";
  }
}

export class OpengrepTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Opengrep did not finish within ${timeoutMs}ms; the process group was killed`);
    this.name = "OpengrepTimeoutError";
  }
}

/** Non-zero exit, a kill by an outside signal, or output that is not a report. */
export class OpengrepScanError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly errors: OpengrepReportedError[]
  ) {
    super(message);
    this.name = "OpengrepScanError";
  }
}

// ---------------------------------------------------------------------------
// Binary resolution + pinning
// ---------------------------------------------------------------------------

export function devOpengrepBinaryPath(): string {
  return path.join(
    os.homedir(),
    ".local",
    "share",
    "vibeaudit",
    "opengrep",
    OPENGREP_VERSION,
    "opengrep"
  );
}

/**
 * Where the binary is looked for, in order. `OPENGREP_BIN` is explicit config:
 * when set it is the only candidate — a typo must fail loudly, not fall back.
 */
export function opengrepBinaryCandidates(): string[] {
  const configured = validateEnv().OPENGREP_BIN;
  if (configured) return [path.resolve(configured)];
  return [OPENGREP_SYSTEM_PATH, devOpengrepBinaryPath()];
}

export async function resolveOpengrepBinaryPath(): Promise<string> {
  const candidates = opengrepBinaryCandidates();
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  throw new OpengrepBinaryError(
    `Opengrep ${OPENGREP_VERSION} not found or not executable (looked at: ${candidates.join(", ")}). ${INSTALL_HINT}`
  );
}

export function currentOpengrepPlatform(): OpengrepPlatform {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64-musl";
  if (process.platform === "linux" && process.arch === "arm64") return "linux-arm64-musl";
  throw new OpengrepBinaryError(
    `No pinned Opengrep build for ${process.platform}/${process.arch} (pinned: ${Object.keys(OPENGREP_SHA256).join(", ")})`
  );
}

/**
 * Full check of the binary that scans would use right now: the file's sha256
 * must equal the platform's pin, then `--version` must equal OPENGREP_VERSION.
 * Not memoized — callers stamp the result on a run, so it reflects the disk.
 */
export async function verifyOpengrepBinary(): Promise<VerifiedOpengrepBinary> {
  const binaryPath = await resolveOpengrepBinaryPath();
  const verified = await verifyBinaryAt(binaryPath);
  verifiedBinaries.set(binaryPath, Promise.resolve(verified));
  return verified;
}

async function verifyBinaryAt(binaryPath: string): Promise<VerifiedOpengrepBinary> {
  const platform = currentOpengrepPlatform();
  // The hash is checked before the first run of this path, and the result is
  // cached per path for the process: a file replaced after the check is not
  // hashed again.
  const sha256 = await sha256File(binaryPath);
  const expectedSha = OPENGREP_SHA256[platform];
  if (sha256 !== expectedSha) {
    throw new OpengrepBinaryError(
      `Opengrep binary at ${binaryPath} is not the pinned ${platform} build: sha256 ${sha256}, expected ${expectedSha}. ${INSTALL_HINT}`
    );
  }
  const version = await readBinaryVersion(binaryPath);
  if (version !== OPENGREP_VERSION) {
    throw new OpengrepBinaryError(
      `Opengrep version mismatch at ${binaryPath}: expected ${OPENGREP_VERSION}, found ${version || "<empty>"}. ${INSTALL_HINT}`
    );
  }
  log.info("[Opengrep] binary verified", { path: binaryPath, version, sha256 });
  return { version, sha256, path: binaryPath };
}

// Scans verify once per binary path per process; a failed check is evicted so
// a later install is picked up without a restart.
const verifiedBinaries = new Map<string, Promise<VerifiedOpengrepBinary>>();

async function ensureVerifiedBinary(): Promise<VerifiedOpengrepBinary> {
  const binaryPath = await resolveOpengrepBinaryPath();
  const cached = verifiedBinaries.get(binaryPath);
  if (cached) return cached;
  const pending = verifyBinaryAt(binaryPath).catch((error: unknown) => {
    verifiedBinaries.delete(binaryPath);
    throw error;
  });
  verifiedBinaries.set(binaryPath, pending);
  return pending;
}

async function readBinaryVersion(binaryPath: string): Promise<string> {
  const result = await runOpengrepProcess(binaryPath, ["--version"], {
    cwd: opengrepHome(),
    timeoutMs: VERSION_TIMEOUT_MS,
    maxStdoutBytes: 64 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new OpengrepBinaryError(
      `${binaryPath} --version failed (${describeExit(result)}): ${result.stderrTail.trim()}. ${INSTALL_HINT}`
    );
  }
  const lines = result.stdout.trim().split(/\r?\n/);
  return (lines[lines.length - 1] ?? "").trim();
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    if (!stat.isFile()) return false;
    await fs.access(candidate, fsConstants.X_OK);
    return true;
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT", "ENOTDIR", "EACCES")) return false;
    throw error;
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

// ---------------------------------------------------------------------------
// Scan + validate
// ---------------------------------------------------------------------------

export async function runOpengrepScan(
  opts: OpengrepScanOptions
): Promise<OpengrepScanOutput> {
  const { cwd, rulesPath, targets, signal } = opts;
  const timeoutMs = opts.timeoutMs ?? OPENGREP_DEFAULT_TIMEOUT_MS;
  if (signal?.aborted) throw new AuditCanceledError("Opengrep scan canceled before start");
  if (targets && targets.length === 0) {
    // Opengrep reads "no targets" as "scan the cwd"; an empty list from a
    // caller means a bug upstream, never "everything".
    throw new Error("runOpengrepScan: targets is empty; omit it to scan the whole cwd");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`runOpengrepScan: timeoutMs must be a positive number, got ${timeoutMs}`);
  }
  await assertDirectory(cwd);

  const binary = await ensureVerifiedBinary();
  // `--` ends option parsing: a client file named `--config=…` stays a path.
  const args = [
    ...SCAN_FLAGS,
    "--config",
    rulesPath,
    ...(targets ? ["--", ...targets] : []),
  ];

  const startedAt = Date.now();
  const result = await runOpengrepProcess(binary.path, args, {
    cwd,
    timeoutMs,
    signal,
    maxStdoutBytes: OPENGREP_MAX_OUTPUT_BYTES,
  });

  const parsed = parseReport(result.stdout);
  if (result.exitCode !== 0) {
    const errors = parsed.ok ? normalizeErrors(parsed.report.errors) : [];
    const detail =
      errors.length > 0 ? errors.map(formatReportedError).join("; ") : result.stderrTail.trim();
    throw new OpengrepScanError(
      `Opengrep scan failed (${describeExit(result)}): ${detail}`,
      result.exitCode,
      errors
    );
  }
  if (!parsed.ok) {
    throw new OpengrepScanError(
      `Opengrep scan exited 0 but its output is not a JSON report: ${parsed.reason}`,
      0,
      []
    );
  }

  const output: OpengrepScanOutput = {
    version: parsed.report.version,
    matches: parsed.report.results.map(toMatch).sort(compareMatches),
    scannedPaths: [...new Set(parsed.report.paths.scanned)].sort(compareText),
    errors: normalizeErrors(parsed.report.errors),
  };
  log.info("[Opengrep] scan finished", {
    cwd,
    targets: targets?.length ?? null,
    matches: output.matches.length,
    scannedPaths: output.scannedPaths.length,
    errors: output.errors.length,
    durationMs: Date.now() - startedAt,
  });
  return output;
}

/**
 * `opengrep scan --validate` on a rules file. Invalid rules are a verdict
 * (`ok: false` + every reported problem); a missing binary, a timeout or a kill
 * are infrastructure failures and throw.
 */
export async function validateOpengrepRules(
  rulesPath: string
): Promise<{ ok: true } | { ok: false; message: string }> {
  const binary = await ensureVerifiedBinary();
  const absoluteRulesPath = path.resolve(rulesPath);
  // No search runs, so the cwd is the private HOME: it always exists and is
  // never a client tree.
  const result = await runOpengrepProcess(
    binary.path,
    [...VALIDATE_FLAGS, "--config", absoluteRulesPath],
    {
      cwd: opengrepHome(),
      timeoutMs: VALIDATE_TIMEOUT_MS,
      maxStdoutBytes: OPENGREP_MAX_OUTPUT_BYTES,
    }
  );
  if (result.exitCode === 0) return { ok: true };
  if (result.exitCode === null) {
    throw new OpengrepScanError(
      `opengrep --validate did not finish (${describeExit(result)})`,
      null,
      []
    );
  }
  const parsed = parseReport(result.stdout);
  const errors = parsed.ok ? normalizeErrors(parsed.report.errors) : [];
  const message =
    errors.length > 0
      ? errors.map(formatReportedError).join("\n")
      : `opengrep --validate exited ${result.exitCode}: ${result.stderrTail.trim()}`;
  return { ok: false, message };
}

// ---------------------------------------------------------------------------
// Report parsing + normalization
// ---------------------------------------------------------------------------

const positionSchema = z.object({ line: z.number().int(), col: z.number().int() });

const resultSchema = z.object({
  check_id: z.string(),
  path: z.string(),
  start: positionSchema,
  end: positionSchema,
  extra: z.object({
    lines: z.string().optional(),
    metavars: z
      .record(z.string(), z.object({ abstract_content: z.string().optional() }))
      .optional(),
  }),
});

const reportedErrorSchema = z.object({
  // A plain string ("Timeout") or a tuple (["PartialParsing", [spans…]]).
  type: z.unknown().optional(),
  message: z.string().optional(),
  long_msg: z.string().optional(),
  short_msg: z.string().optional(),
  path: z.string().optional(),
  rule_id: z.string().optional(),
  spans: z.array(z.object({ file: z.string().optional() })).optional(),
});

const reportSchema = z.object({
  version: z.string(),
  results: z.array(resultSchema),
  errors: z.array(reportedErrorSchema),
  paths: z.object({ scanned: z.array(z.string()).optional().default([]) }),
});

type OpengrepReport = z.infer<typeof reportSchema>;

function parseReport(
  stdout: string
): { ok: true; report: OpengrepReport } | { ok: false; reason: string } {
  if (stdout.trim() === "") return { ok: false, reason: "empty stdout" };
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch (error) {
    return { ok: false, reason: `invalid JSON (${(error as Error).message})` };
  }
  const result = reportSchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, reason: `unexpected report shape (${result.error.message})` };
  }
  return { ok: true, report: result.data };
}

function toMatch(result: OpengrepReport["results"][number]): OpengrepMatch {
  const metavars = Object.entries(result.extra.metavars ?? {})
    .filter((entry): entry is [string, { abstract_content: string }] =>
      typeof entry[1].abstract_content === "string"
    )
    .map(([name, value]): [string, string] => [name, value.abstract_content])
    .sort(([a], [b]) => compareText(a, b));
  return {
    ruleId: result.check_id,
    path: result.path,
    startLine: result.start.line,
    startCol: result.start.col,
    endLine: result.end.line,
    endCol: result.end.col,
    lines: result.extra.lines ?? "",
    metavars: Object.fromEntries(metavars),
  };
}

function normalizeErrors(errors: OpengrepReport["errors"]): OpengrepReportedError[] {
  return errors
    .map((error): OpengrepReportedError => {
      const type = errorTypeName(error.type);
      return {
        path: error.path ?? error.spans?.find((span) => span.file)?.file ?? null,
        ruleId: error.rule_id ?? null,
        type,
        message: error.message ?? error.long_msg ?? error.short_msg ?? type,
      };
    })
    .sort(
      (a, b) =>
        compareText(a.path ?? "", b.path ?? "") ||
        compareText(a.ruleId ?? "", b.ruleId ?? "") ||
        compareText(a.type, b.type) ||
        compareText(a.message, b.message)
    );
}

function errorTypeName(type: unknown): string {
  if (typeof type === "string") return type;
  if (Array.isArray(type) && typeof type[0] === "string") return type[0];
  return "Unknown";
}

function formatReportedError(error: OpengrepReportedError): string {
  const where = [
    error.ruleId ? `rule ${error.ruleId}` : null,
    error.path,
  ].filter(Boolean);
  return `${where.length > 0 ? `${where.join(" @ ")}: ` : ""}${error.type}: ${error.message}`;
}

/** Code-unit order: identical on every machine and locale. */
function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// (ruleId, path, startLine, startCol) is the contract order; the end position
// and the text only break ties, so the order is total even under `--jobs 2`.
function compareMatches(a: OpengrepMatch, b: OpengrepMatch): number {
  return (
    compareText(a.ruleId, b.ruleId) ||
    compareText(a.path, b.path) ||
    a.startLine - b.startLine ||
    a.startCol - b.startCol ||
    a.endLine - b.endLine ||
    a.endCol - b.endCol ||
    compareText(a.lines, b.lines)
  );
}

// ---------------------------------------------------------------------------
// Process management
// ---------------------------------------------------------------------------

type ProcessResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderrTail: string;
};

type ProcessOptions = {
  cwd: string;
  timeoutMs: number;
  maxStdoutBytes: number;
  signal?: AbortSignal;
};

// Process groups still alive, so a worker that exits takes them along.
const liveProcessGroups = new Set<number>();
let processHome: string | null = null;
let exitHookInstalled = false;

const HOME_DIR_PREFIX = "vibeaudit-opengrep-";
// `vibeaudit-opengrep-<owner pid>-<random>`: the pid tells a later process
// whether the owner is still alive.
const HOME_DIR_PATTERN = /^vibeaudit-opengrep-(\d+)-/;

/**
 * The HOME every Opengrep call gets: a private 0700 temp dir, one per process.
 * The binary unpacks ~250 MB of runtime into `$HOME/.cache` on first use; a
 * fresh HOME per call measured 4.4 s + 250 MB of writes per scan against
 * 1.1 s warm. The first `--version` (binary verification) warms it before any
 * scan runs. Removed on process exit; a process that dies without an `exit`
 * event (SIGKILL, OOM, a test pool tearing its forks down) leaves it behind,
 * so the next process sweeps the dirs of dead owners before making its own.
 */
function opengrepHome(): string {
  if (!processHome) {
    removeOrphanedHomes();
    processHome = mkdtempSync(path.join(os.tmpdir(), `${HOME_DIR_PREFIX}${process.pid}-`));
    installExitHook();
  } else if (!existsSync(processHome)) {
    // A long-lived dev worker can outlive its temp dir (macOS cleans $TMPDIR).
    // The next call re-creates it and pays the unpack again.
    mkdirSync(processHome, { recursive: true, mode: 0o700 });
  }
  return processHome;
}

function removeOrphanedHomes(): void {
  const tmp = os.tmpdir();
  for (const entry of readdirSync(tmp)) {
    const owner = HOME_DIR_PATTERN.exec(entry);
    if (!owner) continue;
    const pid = Number(owner[1]);
    if (pid === process.pid || isProcessAlive(pid)) continue;
    const dir = path.join(tmp, entry);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      // Not fatal: a dir we cannot remove (another user's, on a shared /tmp)
      // costs disk, not correctness. This process still gets its own HOME.
      log.warn("[Opengrep] could not remove an orphaned HOME", {
        dir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: no such process. EPERM means it exists under another user, and
    // anything else is unknown: keep the dir rather than delete a live HOME.
    return !hasErrnoCode(error, "ESRCH");
  }
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const pid of liveProcessGroups) killProcessGroup(pid);
    if (processHome) rmSync(processHome, { recursive: true, force: true });
  });
}

type ScrubbedEnv = { PATH: string; HOME: string; LANG: "C.UTF-8" };

/**
 * The child's whole env: no API keys, DB URLs or user config reach Opengrep.
 * Next.js augments `NodeJS.ProcessEnv` with a required `NODE_ENV` — true for
 * this process's own env, not for a child's — hence the assertion at the
 * spawn call instead of smuggling a fourth variable in.
 */
function scrubbedEnv(): ScrubbedEnv {
  return {
    PATH: process.env.PATH || FALLBACK_PATH,
    HOME: opengrepHome(),
    LANG: "C.UTF-8",
  };
}

function killProcessGroup(pid: number): void {
  try {
    // Negative pid = the whole group: the CLI and every worker it forked.
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    // ESRCH: the group is already gone, nothing left to kill.
    if (!hasErrnoCode(error, "ESRCH")) {
      log.warn("[Opengrep] failed to kill process group", {
        pid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function runOpengrepProcess(
  binaryPath: string,
  args: string[],
  opts: ProcessOptions
): Promise<ProcessResult> {
  if (opts.signal?.aborted) {
    return Promise.reject(new AuditCanceledError("Opengrep run canceled before start"));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      cwd: opts.cwd,
      env: scrubbedEnv() as unknown as NodeJS.ProcessEnv,
      // Own process group (setsid), so one kill(-pid) reaches every process.
      detached: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (pid !== undefined) liveProcessGroups.add(pid);

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrTail = "";
    let settled = false;

    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      action();
    };
    const killAndReject = (error: Error) => {
      if (pid !== undefined) killProcessGroup(pid);
      settle(() => reject(error));
    };

    const timer = setTimeout(
      () => killAndReject(new OpengrepTimeoutError(opts.timeoutMs)),
      opts.timeoutMs
    );
    const onAbort = () => killAndReject(new AuditCanceledError("Opengrep run canceled"));
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > opts.maxStdoutBytes) {
        killAndReject(new OpengrepOutputTooLargeError(opts.maxStdoutBytes));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (pid !== undefined) liveProcessGroups.delete(pid);
      settle(() =>
        reject(
          hasErrnoCode(error, "ENOENT", "EACCES")
            ? new OpengrepBinaryError(
                `Cannot start Opengrep at ${binaryPath} (${error.code}). ${INSTALL_HINT}`
              )
            : error
        )
      );
    });
    child.on("close", (exitCode, signal) => {
      if (pid !== undefined) liveProcessGroups.delete(pid);
      settle(() =>
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderrTail,
        })
      );
    });
  });
}

async function assertDirectory(dir: string): Promise<void> {
  const stat = await fs.stat(dir).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT", "ENOTDIR")) return null;
    throw error;
  });
  if (!stat?.isDirectory()) {
    // Checked up front: spawn reports a missing cwd as ENOENT on the binary.
    throw new Error(`Opengrep cwd is not a directory: ${dir}`);
  }
}

function describeExit(result: ProcessResult): string {
  return result.exitCode === null
    ? `killed by ${result.signal ?? "unknown signal"}`
    : `exit ${result.exitCode}`;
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

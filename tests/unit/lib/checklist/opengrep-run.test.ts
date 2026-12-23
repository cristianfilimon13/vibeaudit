/**
 * The Opengrep wrapper with the process mocked: arguments,
 * env, sorting, output cap, timeout/abort group kill, error mapping, binary
 * pinning. The real binary is exercised in tests/checklist-engine/.
 */
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

const { FAKE_BINARY_CONTENT, spawnMock } = vi.hoisted(() => ({
  FAKE_BINARY_CONTENT: "#!/bin/sh\n# fake opengrep for the unit tier\n",
  spawnMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  default: { spawn: spawnMock },
  spawn: spawnMock,
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
// Pin the fake binary's hash on every platform, so verification passes on the
// fake and the tests do not depend on the machine they run on.
vi.mock("@/lib/checklist/opengrep/version", async () => {
  const { createHash } = await import("node:crypto");
  const sha = createHash("sha256").update(FAKE_BINARY_CONTENT).digest("hex");
  return {
    OPENGREP_VERSION: "1.30.0",
    OPENGREP_SHA256: {
      "darwin-arm64": sha,
      "linux-x64-musl": sha,
      "linux-arm64-musl": sha,
    },
  };
});

import { AuditCanceledError } from "@/lib/audit/cancellation";
import {
  OPENGREP_MAX_OUTPUT_BYTES,
  OPENGREP_SYSTEM_PATH,
  OpengrepBinaryError,
  OpengrepOutputTooLargeError,
  OpengrepScanError,
  OpengrepTimeoutError,
  currentOpengrepPlatform,
  opengrepBinaryCandidates,
  runOpengrepScan,
  validateOpengrepRules,
  verifyOpengrepBinary,
} from "@/lib/checklist/opengrep/run";

// ---------------------------------------------------------------------------
// Fake child processes
// ---------------------------------------------------------------------------

type Script = {
  stdout?: string | Buffer;
  stderr?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  /** Never exits on its own: only a group kill ends it. */
  hang?: boolean;
  /** Emit a spawn error instead of running. */
  spawnError?: string;
};

type FakeChild = EventEmitter & {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
};

const children = new Map<number, FakeChild>();
let nextPid = 7000;

function scriptedChild(script: Script): FakeChild {
  const child = Object.assign(new EventEmitter(), {
    pid: nextPid++,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  children.set(child.pid, child);
  setImmediate(() => {
    if (script.spawnError) {
      child.emit("error", Object.assign(new Error(script.spawnError), { code: script.spawnError }));
      return;
    }
    if (script.hang) {
      if (script.stdout !== undefined) child.stdout.write(script.stdout);
      return;
    }
    // "close" only after both streams drained, like a real child.
    let open = 2;
    const drained = () => {
      open -= 1;
      if (open === 0) child.emit("close", script.exitCode === undefined ? 0 : script.exitCode, script.signal ?? null);
    };
    child.stdout.on("end", drained);
    child.stderr.on("end", drained);
    child.stdout.end(script.stdout ?? "");
    child.stderr.end(script.stderr ?? "");
  });
  return child;
}

let versionScript: Script;
let scanScript: Script;
let validateScript: Script;

type SpawnCall = { file: string; args: string[]; options: Record<string, unknown> };
function spawnCalls(): SpawnCall[] {
  return spawnMock.mock.calls.map(([file, args, options]) => ({
    file: file as string,
    args: args as string[],
    options: options as Record<string, unknown>,
  }));
}
function scanCalls(): SpawnCall[] {
  return spawnCalls().filter((call) => call.args[0] === "scan" && !call.args.includes("--validate"));
}

// ---------------------------------------------------------------------------
// Report fixtures
// ---------------------------------------------------------------------------

type RawResult = {
  check_id: string;
  path: string;
  start: [number, number];
  end: [number, number];
  lines?: string;
  metavars?: Record<string, string>;
};

function report(opts: {
  results?: RawResult[];
  errors?: unknown[];
  scanned?: string[];
  version?: string;
}): string {
  return JSON.stringify({
    version: opts.version ?? "1.30.0",
    results: (opts.results ?? []).map((r) => ({
      check_id: r.check_id,
      path: r.path,
      start: { line: r.start[0], col: r.start[1], offset: 0 },
      end: { line: r.end[0], col: r.end[1], offset: 0 },
      extra: {
        lines: r.lines ?? "",
        message: "m",
        severity: "WARNING",
        metadata: {},
        is_ignored: false,
        metavars: Object.fromEntries(
          Object.entries(r.metavars ?? {}).map(([name, value]) => [
            name,
            { start: {}, end: {}, abstract_content: value },
          ])
        ),
      },
    })),
    errors: opts.errors ?? [],
    paths: { scanned: opts.scanned ?? [] },
    skipped_rules: [],
  });
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let tempRoot: string;
let fakeBinary: string;
let projectDir: string;
let killSpy: MockInstance<typeof process.kill>;

beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-og-unit-"));
  fakeBinary = path.join(tempRoot, "opengrep");
  writeFileSync(fakeBinary, FAKE_BINARY_CONTENT);
  chmodSync(fakeBinary, 0o755);
  writeFileSync(path.join(tempRoot, "rules.yaml"), "rules: []\n");
  projectDir = mkdtempSync(path.join(tempRoot, "project-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.OPENGREP_BIN = fakeBinary;
  versionScript = { stdout: "1.30.0\n" };
  scanScript = { stdout: report({}) };
  validateScript = { stdout: "" };
  spawnMock.mockReset();
  spawnMock.mockImplementation((_file: string, args: string[]) => {
    if (args[0] === "--version") return scriptedChild(versionScript);
    if (args.includes("--validate")) return scriptedChild(validateScript);
    return scriptedChild(scanScript);
  });
  // A group kill ends the fake child the way SIGKILL ends a real one.
  killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    const child = children.get(Math.abs(pid));
    if (child) setImmediate(() => child.emit("close", null, signal ?? "SIGTERM"));
    return true;
  });
});

afterEach(() => {
  killSpy.mockRestore();
  delete process.env.OPENGREP_BIN;
});

const RULES = "/abs/rules/checklist.yaml";

// ---------------------------------------------------------------------------
// Arguments + env
// ---------------------------------------------------------------------------

describe("runOpengrepScan — process invocation", () => {
  it("spawns the verified binary with the fixed flags, no shell, its own process group", async () => {
    await runOpengrepScan({ cwd: projectDir, rulesPath: RULES });

    const [scan] = scanCalls();
    expect(scan.file).toBe(fakeBinary);
    expect(scan.args).toEqual([
      "scan",
      "--json",
      "--disable-version-check",
      "--no-rewrite-rule-ids",
      "--disable-nosem",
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
      "--config",
      RULES,
    ]);
    expect(scan.options).toMatchObject({
      cwd: projectDir,
      detached: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
  });

  it("passes a scrubbed env: PATH, a private temp HOME and LANG=C.UTF-8, nothing else", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-must-not-leak";
    try {
      await runOpengrepScan({ cwd: projectDir, rulesPath: RULES });
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }

    const env = scanCalls()[0].options.env as Record<string, string>;
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH"]);
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.HOME.startsWith(path.join(os.tmpdir(), "vibeaudit-opengrep-"))).toBe(true);
    expect(env.HOME).not.toBe(os.homedir());
  });

  it("puts targets after `--`, so a file named like a flag stays a path", async () => {
    await runOpengrepScan({
      cwd: projectDir,
      rulesPath: RULES,
      targets: ["src/app/page.tsx", "--config=https://evil.example"],
    });

    expect(scanCalls()[0].args.slice(-5)).toEqual([
      "--config",
      RULES,
      "--",
      "src/app/page.tsx",
      "--config=https://evil.example",
    ]);
  });

  it("verifies a binary once per process, before its first scan", async () => {
    // A path no earlier test used, so the verification cache starts cold.
    const sameBuild = path.join(tempRoot, "opengrep-verify-once");
    writeFileSync(sameBuild, FAKE_BINARY_CONTENT);
    chmodSync(sameBuild, 0o755);
    process.env.OPENGREP_BIN = sameBuild;

    await Promise.all([
      runOpengrepScan({ cwd: projectDir, rulesPath: RULES }),
      runOpengrepScan({ cwd: projectDir, rulesPath: RULES }),
    ]);
    await runOpengrepScan({ cwd: projectDir, rulesPath: RULES });

    const calls = spawnCalls();
    expect(calls.filter((call) => call.args[0] === "--version")).toHaveLength(1);
    expect(calls[0].args).toEqual(["--version"]);
    expect(scanCalls()).toHaveLength(3);
  });

  it("refuses an empty targets list instead of scanning the whole cwd", async () => {
    await expect(
      runOpengrepScan({ cwd: projectDir, rulesPath: RULES, targets: [] })
    ).rejects.toThrow(/targets is empty/);
    expect(scanCalls()).toHaveLength(0);
  });

  it("refuses a cwd that is not a directory", async () => {
    await expect(
      runOpengrepScan({ cwd: path.join(tempRoot, "missing"), rulesPath: RULES })
    ).rejects.toThrow(/not a directory/);
  });
});

// ---------------------------------------------------------------------------
// Output normalization
// ---------------------------------------------------------------------------

describe("runOpengrepScan — report normalization", () => {
  it("sorts matches on (ruleId, path, startLine, startCol) and maps metavars to abstract_content", async () => {
    scanScript = {
      stdout: report({
        results: [
          { check_id: "b.rule", path: "src/a.ts", start: [1, 1], end: [1, 5] },
          { check_id: "a.rule", path: "src/b.ts", start: [3, 9], end: [3, 20] },
          { check_id: "a.rule", path: "src/b.ts", start: [3, 2], end: [3, 20] },
          { check_id: "a.rule", path: "src/a.ts", start: [10, 1], end: [10, 4] },
          {
            check_id: "a.rule",
            path: "src/a.ts",
            start: [2, 7],
            end: [2, 30],
            lines: "  await prisma.user.findMany();",
            metavars: { $MODEL: "user", $METHOD: "findMany" },
          },
        ],
        scanned: ["src/b.ts", "src/a.ts"],
      }),
    };

    const output = await runOpengrepScan({ cwd: projectDir, rulesPath: RULES });

    expect(output.matches.map((m) => [m.ruleId, m.path, m.startLine, m.startCol])).toEqual([
      ["a.rule", "src/a.ts", 2, 7],
      ["a.rule", "src/a.ts", 10, 1],
      ["a.rule", "src/b.ts", 3, 2],
      ["a.rule", "src/b.ts", 3, 9],
      ["b.rule", "src/a.ts", 1, 1],
    ]);
    expect(output.matches[0]).toEqual({
      ruleId: "a.rule",
      path: "src/a.ts",
      startLine: 2,
      startCol: 7,
      endLine: 2,
      endCol: 30,
      lines: "  await prisma.user.findMany();",
      metavars: { $METHOD: "findMany", $MODEL: "user" },
    });
    expect(output.scannedPaths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(output.version).toBe("1.30.0");
  });

  it("keeps ruleId exactly as the YAML id: the path prefix is switched off at the source", async () => {
    // Opengrep's default rewrite would report `rules.auth.session-check.inventory`
    // for a rule in rules/x.yaml. The wrapper turns it off (--no-rewrite-rule-ids),
    // so a dotted id is never cut to its last segment or left prefixed.
    scanScript = {
      stdout: report({
        results: [
          {
            check_id: "auth.session-check.inventory",
            path: "src/app/api/items/route.ts",
            start: [4, 1],
            end: [9, 2],
          },
        ],
      }),
    };

    const output = await runOpengrepScan({ cwd: projectDir, rulesPath: "rules/x.yaml" });

    expect(scanCalls()[0].args).toContain("--no-rewrite-rule-ids");
    expect(output.matches[0].ruleId).toBe("auth.session-check.inventory");
  });

  it("normalizes errors: tuple types, span paths, rule ids; sorted", async () => {
    scanScript = {
      stdout: report({
        errors: [
          {
            code: 3,
            level: "warn",
            type: ["PartialParsing", [{ path: "src/z.ts" }]],
            message: "Syntax error at line src/z.ts:1",
            path: "src/z.ts",
          },
          {
            code: 2,
            level: "warn",
            type: "Timeout",
            rule_id: "a.rule",
            message: "Timeout when running a.rule on src/a.ts",
            spans: [{ file: "src/a.ts" }],
          },
          { code: 2, level: "error", type: "SemgrepError", long_msg: "engine hiccup" },
        ],
      }),
    };

    const output = await runOpengrepScan({ cwd: projectDir, rulesPath: RULES });

    expect(output.errors).toEqual([
      { path: null, ruleId: null, type: "SemgrepError", message: "engine hiccup" },
      {
        path: "src/a.ts",
        ruleId: "a.rule",
        type: "Timeout",
        message: "Timeout when running a.rule on src/a.ts",
      },
      {
        path: "src/z.ts",
        ruleId: null,
        type: "PartialParsing",
        message: "Syntax error at line src/z.ts:1",
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Failure modes
// ---------------------------------------------------------------------------

describe("runOpengrepScan — failure modes", () => {
  it("caps the JSON output at 20 MB: kills the process group, throws OpengrepOutputTooLargeError", async () => {
    scanScript = { stdout: Buffer.alloc(OPENGREP_MAX_OUTPUT_BYTES + 1, 0x20), hang: true };

    await expect(runOpengrepScan({ cwd: projectDir, rulesPath: RULES })).rejects.toBeInstanceOf(
      OpengrepOutputTooLargeError
    );

    const scanPid = spawnMock.mock.results.at(-1)?.value.pid as number;
    expect(killSpy).toHaveBeenCalledWith(-scanPid, "SIGKILL");
  });

  it("kills the process group and throws OpengrepTimeoutError when the timeout fires", async () => {
    scanScript = { hang: true };

    await expect(
      runOpengrepScan({ cwd: projectDir, rulesPath: RULES, timeoutMs: 30 })
    ).rejects.toBeInstanceOf(OpengrepTimeoutError);

    const scanPid = spawnMock.mock.results.at(-1)?.value.pid as number;
    expect(killSpy).toHaveBeenCalledWith(-scanPid, "SIGKILL");
  });

  it("kills the process group and throws AuditCanceledError on abort", async () => {
    scanScript = { hang: true };
    const controller = new AbortController();

    const pending = runOpengrepScan({
      cwd: projectDir,
      rulesPath: RULES,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(scanCalls()).toHaveLength(1));
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(AuditCanceledError);
    const scanPid = spawnMock.mock.results.at(-1)?.value.pid as number;
    expect(killSpy).toHaveBeenCalledWith(-scanPid, "SIGKILL");
  });

  it("does not spawn at all when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      runOpengrepScan({ cwd: projectDir, rulesPath: RULES, signal: controller.signal })
    ).rejects.toBeInstanceOf(AuditCanceledError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("throws OpengrepScanError with the exit code and Opengrep's own messages on a non-zero exit", async () => {
    scanScript = {
      exitCode: 2,
      stdout: report({
        errors: [{ code: 2, level: "error", type: "SemgrepError", message: "File not found: src/gone.ts" }],
      }),
    };

    const error = await runOpengrepScan({ cwd: projectDir, rulesPath: RULES }).then(
      () => null,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(OpengrepScanError);
    expect((error as OpengrepScanError).exitCode).toBe(2);
    expect((error as OpengrepScanError).message).toContain("File not found: src/gone.ts");
  });

  it("throws OpengrepScanError when exit 0 comes with output that is not a report", async () => {
    scanScript = { stdout: "{ not json" };

    await expect(runOpengrepScan({ cwd: projectDir, rulesPath: RULES })).rejects.toThrow(
      /not a JSON report/
    );
  });
});

// ---------------------------------------------------------------------------
// validateOpengrepRules
// ---------------------------------------------------------------------------

describe("validateOpengrepRules", () => {
  it("runs `scan --validate` on the absolute rules path from the private HOME, ok on exit 0", async () => {
    const rulesPath = path.join(tempRoot, "rules.yaml");

    await expect(validateOpengrepRules(rulesPath)).resolves.toEqual({ ok: true });

    const call = spawnCalls().find((c) => c.args.includes("--validate"));
    expect(call?.args).toEqual([
      "scan",
      "--validate",
      "--json",
      "--disable-version-check",
      "--no-rewrite-rule-ids",
      "--config",
      rulesPath,
    ]);
    // Never the rules dir or a client tree: the private HOME, same as the child's.
    const childEnv = call?.options["env"] as Record<string, string>;
    expect(call?.options.cwd).toBe(childEnv.HOME);
  });

  it("returns ok: false with every reported problem on a non-zero exit", async () => {
    validateScript = {
      exitCode: 2,
      stdout: report({
        errors: [
          {
            code: 4,
            type: "InvalidRuleSchemaError",
            long_msg: "One of these properties is missing: 'pattern'",
            spans: [{ file: "rules.yaml" }],
          },
          {
            code: 2,
            type: "Rule parse error",
            rule_id: "auth.session-check.inventory",
            message: "Expected one of `pattern` to be present.",
          },
        ],
      }),
    };

    const result = await validateOpengrepRules(path.join(tempRoot, "rules.yaml"));

    expect(result.ok).toBe(false);
    const message = result.ok ? "" : result.message;
    expect(message).toContain("rule auth.session-check.inventory");
    expect(message).toContain("One of these properties is missing");
  });

  it("throws instead of returning a verdict when the process was killed", async () => {
    validateScript = { exitCode: null, signal: "SIGKILL" };

    await expect(validateOpengrepRules(path.join(tempRoot, "rules.yaml"))).rejects.toBeInstanceOf(
      OpengrepScanError
    );
  });
});

// ---------------------------------------------------------------------------
// Private HOME lifecycle
// ---------------------------------------------------------------------------

describe("private HOME", () => {
  it("is named after this pid, and the first one sweeps HOMEs whose owner process is dead", async () => {
    const deadPid = 999_991;
    const livePid = 999_992;
    const deadHome = path.join(os.tmpdir(), `vibeaudit-opengrep-${deadPid}-unitdead`);
    const liveHome = path.join(os.tmpdir(), `vibeaudit-opengrep-${livePid}-unitlive`);
    mkdirSync(path.join(deadHome, ".cache"), { recursive: true });
    mkdirSync(liveHome, { recursive: true });
    // Signal 0 is the liveness probe: only deadPid is gone; every other pid
    // (including real leftovers on this machine) reads as alive and is kept.
    killSpy.mockImplementation((pid, signal) => {
      if (signal === 0 && pid === deadPid) {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      }
      return true;
    });
    let home: string | undefined;
    try {
      // A fresh module instance: the sweep runs once, when a process makes its HOME.
      vi.resetModules();
      const fresh = await import("@/lib/checklist/opengrep/run");
      await fresh.verifyOpengrepBinary();
      home = (spawnCalls()[0]?.options["env"] as Record<string, string>).HOME;

      expect(path.basename(home)).toMatch(new RegExp(`^vibeaudit-opengrep-${process.pid}-`));
      expect(existsSync(home)).toBe(true);
      expect(existsSync(deadHome)).toBe(false);
      expect(existsSync(liveHome)).toBe(true);
    } finally {
      for (const dir of [deadHome, liveHome, home]) {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Binary resolution + pinning
// ---------------------------------------------------------------------------

describe("binary resolution and pinning", () => {
  it("OPENGREP_BIN is the only candidate when set (resolved to an absolute path)", () => {
    process.env.OPENGREP_BIN = "bin/opengrep";
    expect(opengrepBinaryCandidates()).toEqual([path.resolve("bin/opengrep")]);
  });

  it("falls back to /usr/local/bin/opengrep, then the dev install path", () => {
    delete process.env.OPENGREP_BIN;
    expect(opengrepBinaryCandidates()).toEqual([
      OPENGREP_SYSTEM_PATH,
      path.join(os.homedir(), ".local/share/vibeaudit/opengrep/1.30.0/opengrep"),
    ]);
  });

  it("verifyOpengrepBinary returns version, sha256 and path of the pinned build", async () => {
    const { createHash } = await import("node:crypto");
    const expectedSha = createHash("sha256").update(FAKE_BINARY_CONTENT).digest("hex");

    await expect(verifyOpengrepBinary()).resolves.toEqual({
      version: "1.30.0",
      sha256: expectedSha,
      path: fakeBinary,
    });
  });

  it("throws OpengrepBinaryError naming both versions when --version does not match", async () => {
    versionScript = { stdout: "0.9.0\n" };

    const error = await verifyOpengrepBinary().then(
      () => null,
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(OpengrepBinaryError);
    expect((error as Error).message).toContain("expected 1.30.0");
    expect((error as Error).message).toContain("found 0.9.0");
  });

  it("refuses a binary whose sha256 is not the pin, without running it", async () => {
    const { createHash } = await import("node:crypto");
    const impostorContent = "#!/bin/sh\necho 1.30.0\n";
    const impostor = path.join(tempRoot, "opengrep-impostor");
    writeFileSync(impostor, impostorContent);
    chmodSync(impostor, 0o755);
    process.env.OPENGREP_BIN = impostor;
    const foundSha = createHash("sha256").update(impostorContent).digest("hex");
    const expectedSha = createHash("sha256").update(FAKE_BINARY_CONTENT).digest("hex");
    spawnMock.mockClear();

    const error = await verifyOpengrepBinary().then(
      () => null,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(OpengrepBinaryError);
    expect((error as Error).message).toBe(
      `Opengrep binary at ${impostor} is not the pinned ${currentOpengrepPlatform()} build: ` +
        `sha256 ${foundSha}, expected ${expectedSha}. ` +
        "Run `bash scripts/checklist/install-opengrep.sh`."
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses to scan with a binary that fails verification", async () => {
    const impostor = path.join(tempRoot, "opengrep-impostor-scan");
    writeFileSync(impostor, "#!/bin/sh\necho 1.30.0\n");
    chmodSync(impostor, 0o755);
    process.env.OPENGREP_BIN = impostor;

    await expect(runOpengrepScan({ cwd: projectDir, rulesPath: RULES })).rejects.toBeInstanceOf(
      OpengrepBinaryError
    );
    expect(scanCalls()).toHaveLength(0);
  });

  it("throws OpengrepBinaryError when OPENGREP_BIN points at nothing", async () => {
    process.env.OPENGREP_BIN = path.join(tempRoot, "nope", "opengrep");

    await expect(verifyOpengrepBinary()).rejects.toThrow(/not found or not executable/);
  });

  it("maps a spawn EACCES to OpengrepBinaryError", async () => {
    versionScript = { spawnError: "EACCES" };

    await expect(verifyOpengrepBinary()).rejects.toThrow(/Cannot start Opengrep .*EACCES/);
  });
});

// ---------------------------------------------------------------------------
// Pins + env live in one place each
// ---------------------------------------------------------------------------

describe("pins and env", () => {
  it("install-opengrep.sh pins the same version and sha256 values as version.ts", async () => {
    const actual = await vi.importActual<typeof import("@/lib/checklist/opengrep/version")>(
      "@/lib/checklist/opengrep/version"
    );
    const script = readFileSync(
      path.resolve(__dirname, "../../../../scripts/checklist/install-opengrep.sh"),
      "utf8"
    );
    const pinned = (name: string) => script.match(new RegExp(`^${name}="([^"]+)"$`, "m"))?.[1];

    expect(pinned("OPENGREP_VERSION")).toBe(actual.OPENGREP_VERSION);
    expect(pinned("SHA256_DARWIN_ARM64")).toBe(actual.OPENGREP_SHA256["darwin-arm64"]);
    expect(pinned("SHA256_LINUX_X64_MUSL")).toBe(actual.OPENGREP_SHA256["linux-x64-musl"]);
    expect(pinned("SHA256_LINUX_ARM64_MUSL")).toBe(actual.OPENGREP_SHA256["linux-arm64-musl"]);
    for (const sha of Object.values(actual.OPENGREP_SHA256)) {
      expect(sha).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("declares the checklist env vars with their defaults", async () => {
    const { validateEnv } = await import("@/lib/env");
    const saved = { ...process.env };
    try {
      delete process.env.OPENGREP_BIN;
      delete process.env.CHECKLIST_COMPILE_BUDGET_USD;
      delete process.env.CHECKLIST_JUDGE_BUDGET_USD;
      delete process.env.CHECKLIST_JUDGE_CACHE_DISABLED;
      const defaults = validateEnv();
      expect(defaults.OPENGREP_BIN).toBeUndefined();
      expect(defaults.CHECKLIST_COMPILE_BUDGET_USD).toBe(2);
      expect(defaults.CHECKLIST_JUDGE_BUDGET_USD).toBe(0.5);
      expect(defaults.CHECKLIST_JUDGE_CACHE_DISABLED).toBe(false);

      process.env.OPENGREP_BIN = "  ";
      process.env.CHECKLIST_COMPILE_BUDGET_USD = "3.25";
      process.env.CHECKLIST_JUDGE_BUDGET_USD = "0.1";
      process.env.CHECKLIST_JUDGE_CACHE_DISABLED = "true";
      const set = validateEnv();
      expect(set.OPENGREP_BIN).toBeUndefined();
      expect(set.CHECKLIST_COMPILE_BUDGET_USD).toBe(3.25);
      expect(set.CHECKLIST_JUDGE_BUDGET_USD).toBe(0.1);
      expect(set.CHECKLIST_JUDGE_CACHE_DISABLED).toBe(true);
    } finally {
      process.env = saved;
    }
  });
});

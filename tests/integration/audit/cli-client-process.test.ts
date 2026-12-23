// @vitest-environment node
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Quiet logs; the real scrub, as in the client unit tests.
vi.mock("@/lib/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logger")>();
  return {
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      apiCall: vi.fn(),
      apiError: vi.fn(),
    },
    scrubSecretsFromText: actual.scrubSecretsFromText,
  };
});

import { AuditCanceledError, CLI_KILL_GRACE_MS } from "@/lib/audit/cancellation";
import { sendPromptViaCli } from "@/lib/audit/claude-cli-client";
import { sendPromptViaCodexCli } from "@/lib/audit/codex-cli-client";

import { isAlive, killIfAlive, readPidFile, waitUntil } from "./fixtures/process-helpers";
import { scrubProcessEnv } from "../../scrubbed-env";

/**
 * The CLI clients end to end, on a real process and with no network: a fake
 * CLI script stands in for `claude` or `codex`. The client unit tests mock
 * `spawn`; here the real spawn, env allowlist, cwd and process-group kill run
 * together. The fake writes what it saw to files under the test's temp dir;
 * the paths are in the script text, because the env allowlist keeps any
 * variable the test could set from reaching the fake.
 */

/** The names a CLI child may get: the allowlist of `buildCliEnv`, plus this test's passthrough. */
const SHARED_ALLOWED = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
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
  "VIBEAUDIT_TEST_LOGIN",
  // macOS sets it in every new process itself; the parent does not pass it.
  "__CF_USER_TEXT_ENCODING",
];
const CLAUDE_ALLOWED = new Set([
  ...SHARED_ALLOWED,
  "ANTHROPIC_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "USE_BUILTIN_RIPGREP",
  "DISABLE_AUTOUPDATER",
]);
const CODEX_ALLOWED = new Set([...SHARED_ALLOWED, "CODEX_HOME", "CODEX_CA_CERTIFICATE"]);

/** Worker settings the parent holds and no CLI child may get. */
const WORKER_ONLY = [
  "DATABASE_URL",
  "AUTH_SECRET",
  "OPENROUTER_API_KEY",
  "AUDIT_CLI_ENV_PASSTHROUGH",
  "CLAUDE_CLI_PATH",
  "CODEX_CLI_PATH",
  "NODE_ENV",
];

const CLAUDE_ENVELOPE = JSON.stringify({
  type: "result",
  is_error: false,
  result: "fake answer",
  num_turns: 1,
  usage: { input_tokens: 3, output_tokens: 5 },
});

interface Capture {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: string;
}

let work: string;
let restoreEnv: () => Promise<void>;

beforeEach(async () => {
  restoreEnv = await scrubProcessEnv();
  work = mkdtempSync(join(os.tmpdir(), "vibeaudit-cli-it-"));
  // The fakes quote these paths with single quotes.
  expect(work).not.toContain("'");
  // Secrets the parent holds; none may reach the CLI.
  process.env.OPENROUTER_API_KEY = "sk-or-v1-test-not-a-real-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-not-a-real-key";
  process.env.AUDIT_CLI_ENV_PASSTHROUGH = "VIBEAUDIT_TEST_LOGIN";
  process.env.VIBEAUDIT_TEST_LOGIN = "login-for-the-cli";
});

afterEach(async () => {
  await restoreEnv();
  rmSync(work, { recursive: true, force: true });
});

function writeExecutable(name: string, body: string): string {
  const path = join(work, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

/** A Node fake CLI: reads stdin, writes what it saw to `capturePath`, then runs `onEnd`. */
function nodeFake(capturePath: string, onEnd: string): string {
  return [
    `#!${process.execPath}`,
    `const fs = require("node:fs");`,
    `let stdin = "";`,
    `process.stdin.setEncoding("utf8");`,
    `process.stdin.on("data", (chunk) => { stdin += chunk; });`,
    `process.stdin.on("end", () => {`,
    `  const argv = process.argv.slice(2);`,
    `  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ argv, env: process.env, cwd: process.cwd(), stdin }));`,
    `  ${onEnd}`,
    `});`,
    ``,
  ].join("\n");
}

/**
 * A shell fake CLI that forks a tool ignoring SIGTERM. The tool writes its pid
 * after its trap, the CLI writes its own pid after the fork.
 */
function shellFake(opts: { cliIgnoresTerm: boolean }): string {
  return [
    "#!/bin/sh",
    opts.cliIgnoresTerm ? "trap '' TERM" : "",
    `printf '%s\\n' "$@" > '${join(work, "argv")}'`,
    "cat > /dev/null",
    `sh -c 'trap "" TERM; echo $$ > "$0"; exec sleep 30' '${join(work, "tool.pid")}' &`,
    `echo $$ > '${join(work, "cli.pid")}'`,
    "wait",
    "",
  ].join("\n");
}

/**
 * Both pids are on disk before the first byte. In the orphan case the tool
 * waits for the CLI to exit before writing through the inherited stdout.
 */
function floodingFake(writer: "leader" | "orphan"): string {
  const flood = `head -c ${40 * 1024 * 1024} /dev/zero`;
  return [
    "#!/bin/sh",
    "cat > /dev/null",
    `echo $$ > '${join(work, "cli.pid")}'`,
    writer === "leader"
      ? "sleep 30 &"
      : `sh -c 'while kill -0 "$1" 2>/dev/null; do sleep 0.05; done; ${flood}; exec sleep 30' sh $$ &`,
    `echo $! > '${join(work, "tool.pid")}'`,
    writer === "leader" ? `${flood}; wait` : "exit 0",
    "",
  ].join("\n");
}

/** A shell fake CLI that closes its stdin without reading the prompt, and stays alive. */
function stdinClosingFake(): string {
  return [
    "#!/bin/sh",
    // Closing stdin can immediately trigger EPIPE and a group SIGTERM.
    `echo $$ > '${join(work, "cli.pid")}'`,
    "exec 0<&-",
    "exec sleep 30",
    "",
  ].join("\n");
}

function readCapture(path: string): Capture {
  return JSON.parse(readFileSync(path, "utf8")) as Capture;
}

function argAfter(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

function makeRepo(name = "repo"): string {
  const repo = join(work, name);
  mkdirSync(repo);
  return repo;
}

it("ignores Linux zombies but still detects another running member of their group", () => {
  // A container's PID 1 may leave a zombie visible to kill(0) indefinitely.
  // Simulate its /proc entries even on hosts that reap promptly.
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  try {
    const stat = (pid: number, group: number, state: string) => {
      mkdirSync(join(work, String(pid)), { recursive: true });
      writeFileSync(join(work, String(pid), "stat"), `${pid} (tool) name) ${state} 1 ${group} 0\n`);
    };
    stat(41, 40, "Z");
    stat(42, 50, "R");
    expect(isAlive(41, work)).toBe(false);
    expect(isAlive(-40, work)).toBe(false);
    stat(43, 40, "S");
    expect(isAlive(43, work)).toBe(true);
    expect(isAlive(-40, work)).toBe(true);
  } finally {
    kill.mockRestore();
  }
});

it("keeps polling when the kernel denies a group probe during shutdown", async () => {
  const kill = vi.spyOn(process, "kill")
    .mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "EPERM" }); })
    .mockImplementation(() => { throw Object.assign(new Error(), { code: "ESRCH" }); });
  try {
    expect(await waitUntil(() => !isAlive(-40), 1_000)).toBe(true);
    expect(kill).toHaveBeenCalledTimes(2);
  } finally {
    kill.mockRestore();
  }
});

describe("sendPromptViaCli with a fake claude CLI", () => {
  it(
    "runs it in the repo with the allowlisted env, the prompt on stdin and the operator-settings flags",
    async () => {
      const capture = join(work, "capture.json");
      process.env.CLAUDE_CLI_PATH = writeExecutable(
        "fake-claude.cjs",
        nodeFake(capture, `process.stdout.write(${JSON.stringify(CLAUDE_ENVELOPE)});`)
      );
      const repo = makeRepo();
      // Not vacuous: the parent holds the settings the child must not get.
      expect(process.env.DATABASE_URL).toBeTruthy();
      expect(process.env.AUTH_SECRET).toBeTruthy();

      const response = await sendPromptViaCli("system prompt", "user content", repo, {
        timeoutMs: 20_000,
      });

      expect(response.content).toBe("fake answer");
      expect(response.outputTokens).toBe(5);

      const seen = readCapture(capture);
      expect(seen.stdin).toBe("system prompt\n\nuser content");
      expect(seen.cwd).toBe(realpathSync(repo));
      expect(seen.argv).toContain("--strict-mcp-config");
      expect(argAfter(seen.argv, "--setting-sources")).toBe("user");
      expect(seen.argv).toContain("--no-session-persistence");

      // Empty, so the CLI uses its own login and never bills the instance key.
      expect(seen.env.ANTHROPIC_API_KEY).toBe("");
      expect(seen.env.VIBEAUDIT_TEST_LOGIN).toBe("login-for-the-cli");
      expect(seen.env.PATH).toBe(process.env.PATH);
      for (const name of WORKER_ONLY) expect(seen.env).not.toHaveProperty(name);
      expect(Object.keys(seen.env).filter((name) => !CLAUDE_ALLOWED.has(name))).toEqual([]);
    },
    30_000
  );

  it(
    "waits for the tool that ignored SIGTERM before rejecting on abort",
    async () => {
      process.env.CLAUDE_CLI_PATH = writeExecutable(
        "fake-claude.sh",
        shellFake({ cliIgnoresTerm: false })
      );
      const repo = makeRepo();
      const controller = new AbortController();
      let cli: number | undefined;
      let tool: number | undefined;

      try {
        const outcome = sendPromptViaCli("system prompt", "user content", repo, {
          timeoutMs: 60_000,
          signal: controller.signal,
        }).then(
          () => "resolved",
          (error: unknown) => error
        );
        cli = await readPidFile(join(work, "cli.pid"));
        tool = await readPidFile(join(work, "tool.pid"));
        const toolPid = tool;
        const cliPid = cli;

        const start = Date.now();
        controller.abort();
        // The CLI obeyed SIGTERM. Its tool can still use the checkout.
        expect(await waitUntil(() => !isAlive(cliPid), 2_000)).toBe(true);
        expect(isAlive(toolPid)).toBe(true);

        expect(await outcome).toBeInstanceOf(AuditCanceledError);
        expect(isAlive(toolPid)).toBe(false);
        expect(Date.now() - start).toBeGreaterThanOrEqual(CLI_KILL_GRACE_MS - 10);
      } finally {
        if (tool !== undefined && isAlive(tool)) killIfAlive(tool);
        if (cli !== undefined && isAlive(cli)) killIfAlive(cli);
      }
    },
    CLI_KILL_GRACE_MS + 15_000
  );
});

describe("sendPromptViaCodexCli with a fake codex CLI", () => {
  it(
    "marks the real repo path untrusted, runs there, reads the answer from the output file and removes it",
    async () => {
      const capture = join(work, "capture.json");
      process.env.CODEX_CLI_PATH = writeExecutable(
        "fake-codex.cjs",
        nodeFake(
          capture,
          `fs.writeFileSync(argv[argv.indexOf("--output-last-message") + 1], "codex fake answer");`
        )
      );
      // The repo path is a symlink: the untrusted mark must name where Codex works.
      const realRepo = makeRepo("real-repo");
      const link = join(work, "repo-link");
      symlinkSync(realRepo, link);
      const resolved = realpathSync(realRepo);
      expect(resolved).not.toBe(link);

      const response = await sendPromptViaCodexCli("system prompt", "user content", link, {
        timeoutMs: 20_000,
      });

      expect(response.content).toBe("codex fake answer");

      const seen = readCapture(capture);
      expect(seen.stdin).toBe("system prompt\n\nuser content");
      expect(seen.cwd).toBe(resolved);
      expect(argAfter(seen.argv, "--cd")).toBe(resolved);
      expect(argAfter(seen.argv, "--sandbox")).toBe("read-only");
      expect(seen.argv).toContain("--ephemeral");
      expect(seen.argv).not.toContain("--trust");
      const overrides = seen.argv.flatMap((arg, i) => (arg === "-c" ? [seen.argv[i + 1]] : []));
      expect(overrides).toEqual([
        "project_doc_max_bytes=0",
        "shell_environment_policy.inherit=core",
        "skills.include_instructions=false",
        `projects={${JSON.stringify(resolved)}={trust_level="untrusted"}}`,
      ]);

      expect(seen.env.VIBEAUDIT_TEST_LOGIN).toBe("login-for-the-cli");
      expect(seen.env).not.toHaveProperty("ANTHROPIC_API_KEY");
      for (const name of WORKER_ONLY) expect(seen.env).not.toHaveProperty(name);
      expect(Object.keys(seen.env).filter((name) => !CODEX_ALLOWED.has(name))).toEqual([]);

      const outputPath = argAfter(seen.argv, "--output-last-message");
      expect(outputPath).toBeDefined();
      expect(await waitUntil(() => !existsSync(dirname(outputPath as string)), 2_000)).toBe(true);
    },
    30_000
  );

  it(
    "rejects on timeout, keeps the output dir while the stubborn CLI runs, then kills it and removes the dir",
    async () => {
      process.env.CODEX_CLI_PATH = writeExecutable(
        "fake-codex.sh",
        shellFake({ cliIgnoresTerm: true })
      );
      const repo = makeRepo();
      const timeoutMs = 1_500;
      let cli: number | undefined;
      let tool: number | undefined;
      // The grace period starts at termination. On a loaded host even the
      // continuation that observes the rejection can run noticeably later.
      const termAt = new Map<number, number>();
      const nativeKill = process.kill.bind(process);
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (signal === "SIGTERM") termAt.set(pid, Date.now());
        return nativeKill(pid, signal);
      });

      try {
        const outcome = sendPromptViaCodexCli("system prompt", "user content", repo, {
          timeoutMs,
        }).then(
          () => "resolved",
          (error: unknown) => error
        );
        cli = await readPidFile(join(work, "cli.pid"));
        tool = await readPidFile(join(work, "tool.pid"));
        const toolPid = tool;
        const cliPid = cli;

        expect(await waitUntil(() => termAt.has(-cliPid), timeoutMs + 2_000)).toBe(true);
        const argv = readFileSync(join(work, "argv"), "utf8").split("\n");
        const outputPath = argAfter(argv, "--output-last-message");
        expect(outputPath).toBeDefined();
        const outputDir = dirname(outputPath as string);

        // SIGTERM did nothing: the CLI still runs and may still write its last
        // message. One second in, well inside the grace period, the dir is
        // still there: a removal that does not wait for the exit has run by now.
        await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
        expect(isAlive(cliPid)).toBe(true);
        expect(isAlive(toolPid)).toBe(true);
        expect(existsSync(outputDir)).toBe(true);

        const error = await outcome;
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe(`Codex CLI timeout after ${timeoutMs}ms`);
        expect(isAlive(cliPid)).toBe(false);
        expect(isAlive(toolPid)).toBe(false);
        expect(await waitUntil(() => !existsSync(outputDir), 2_000)).toBe(true);
        expect(termAt.get(-cliPid)).toBeLessThanOrEqual(Date.now() - CLI_KILL_GRACE_MS + 10);
      } finally {
        kill.mockRestore();
        if (tool !== undefined && isAlive(tool)) killIfAlive(tool);
        if (cli !== undefined && isAlive(cli)) killIfAlive(cli);
      }
    },
    CLI_KILL_GRACE_MS + 15_000
  );
});

describe.each([
  ["claude", "CLAUDE_CLI_PATH", sendPromptViaCli],
  ["codex", "CODEX_CLI_PATH", sendPromptViaCodexCli],
] as const)("the output of a misbehaving %s CLI", (_kind, pathVariable, sendPrompt) => {
  it.each(["leader", "orphan"] as const)("rejects on 40 MiB from the %s and kills the whole group", async (writer) => {
    process.env[pathVariable] = writeExecutable("fake-flood.sh", floodingFake(writer));
    const repo = makeRepo();
    let cli: number | undefined;
    let tool: number | undefined;

    try {
      const outcome = sendPrompt("system prompt", "user content", repo, { timeoutMs: 8_000 }).then(
        () => "resolved",
        (error: unknown) => error
      );
      cli = await readPidFile(join(work, "cli.pid"));
      tool = await readPidFile(join(work, "tool.pid"));
      const cliPid = cli;
      const toolPid = tool;

      expect(await outcome).toMatchObject({ code: "output_too_large" });
      const groupStopped = () => !isAlive(cliPid) && !isAlive(toolPid) && !isAlive(-cliPid);
      expect(await waitUntil(groupStopped, 2_000)).toBe(true);
    } finally {
      killIfAlive(tool);
      killIfAlive(cli);
    }
  }, 20_000);

  it("rejects when the CLI closes stdin before the prompt, with no uncaughtException", async () => {
    process.env[pathVariable] = writeExecutable("fake-no-stdin.sh", stdinClosingFake());
    const repo = makeRepo();
    const uncaught: unknown[] = [];
    const listener = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", listener);
    let cli: number | undefined;

    try {
      // More than any pipe buffer holds, so the write still waits at the close.
      const outcome = sendPrompt("system prompt", "p".repeat(4 * 1024 * 1024), repo, {
        timeoutMs: 8_000,
      }).then(
        () => "resolved",
        (error: unknown) => error
      );
      cli = await readPidFile(join(work, "cli.pid"));
      const cliPid = cli;

      expect(await outcome).toMatchObject({ code: "EPIPE" });
      expect(await waitUntil(() => !isAlive(cliPid), 2_000)).toBe(true);
      expect(uncaught).toEqual([]);
    } finally {
      process.removeListener("uncaughtException", listener);
      killIfAlive(cli);
    }
  }, 20_000);
});

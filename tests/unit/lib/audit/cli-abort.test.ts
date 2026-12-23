import { EventEmitter } from "events";
import { existsSync } from "fs";
import { tmpdir } from "os";
import { dirname } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A cancel must actually reach the CLI subprocess.
 *
 * Both CLI engines spawn `claude` / `codex` as a child process and resolve only
 * when it closes. Neither used to accept an AbortSignal, so a canceled
 * run had no way to stop the child — a production run on 2026-08-20 ran a
 * canceled audit for 2h10m and $65.88 past the cancel, then threw the result
 * away because the run was already terminal.
 */

const spawnMock = vi.hoisted(() => vi.fn());

const childProcessMock = vi.hoisted(() => {
  return async (importActual: () => Promise<typeof import("child_process")>) => {
    const actual = await importActual();
    return { ...actual, default: { ...actual, spawn: spawnMock }, spawn: spawnMock };
  };
});

vi.mock("child_process", childProcessMock);
vi.mock("node:child_process", childProcessMock);

vi.mock("@/lib/logger", () => ({
  log: {
    warn: vi.fn(),
    info: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
  scrubSecretsFromText: (t: string) => t,
}));

import { AuditCanceledError, CLI_KILL_GRACE_MS } from "@/lib/audit/cancellation";
import { sendPromptViaCli } from "@/lib/audit/claude-cli-client";
import { CLI_STDOUT_MAX_BYTES } from "@/lib/audit/cli-process";
import { sendPromptViaCodexCli } from "@/lib/audit/codex-cli-client";

/** A child process that never closes on its own — only a kill ends it. */
function makeFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.killed = false;
  child.kill = vi.fn((signal?: string) => {
    child.killed = true;
    // Mirror the real thing: SIGTERM makes the process close with code 143.
    setImmediate(() => child.emit("close", signal === "SIGKILL" ? 137 : 143));
    return true;
  });
  return child;
}

const originalEnv = process.env;

beforeEach(() => {
  vi.clearAllMocks();
  process.env = {
    ...originalEnv,
    DATABASE_URL: "postgresql://test@localhost/test",
    NEXTAUTH_SECRET: "test-secret-value-at-least-32-chars-long",
    NEXTAUTH_URL: "http://localhost:3135",
    ANTHROPIC_API_KEY: "sk-ant-test",
    CLAUDE_CLI_PATH: "/usr/bin/claude",
    CODEX_CLI_PATH: "/usr/bin/codex",
  } as NodeJS.ProcessEnv;
});

// Above every real pid range (Linux caps pids at 2^22, macOS at 99 999), so a
// group signal that escaped the spy could only fail with ESRCH.
const FAKE_GROUP_PID = 9_000_001;

/**
 * A Claude CLI child in its own process group that ignores SIGTERM: only a
 * SIGKILL on the group ends it. `killed` turns true on the first signal, as in
 * Node, so a ladder that reads `killed` never sends the SIGKILL.
 */
function makeWedgedGroupChild() {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };
  child.pid = FAKE_GROUP_PID;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

/** Group signals land here; a SIGKILL on the group ends the fake child. */
function spyOnGroupSignals(child: ReturnType<typeof makeWedgedGroupChild>) {
  let gone = false;
  return vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === -child.pid && gone) throw Object.assign(new Error(), { code: "ESRCH" });
    if (pid === -child.pid && signal === "SIGKILL") {
      gone = true;
      child.emit("exit", null, "SIGKILL");
      child.emit("close", null, "SIGKILL");
    }
    return true;
  });
}

describe.each([
  ["Claude", sendPromptViaCli],
  ["Codex", sendPromptViaCodexCli],
] as const)("%s CLI stop reason", (_kind, sendPrompt) => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps output_too_large when the deadline elapses before escalation", async () => {
    vi.useFakeTimers();
    const child = makeWedgedGroupChild();
    spawnMock.mockReturnValue(child);
    const groupKill = spyOnGroupSignals(child);
    const outcome = sendPrompt("system", "user", tmpdir(), { timeoutMs: 1_000 }).catch(
      (error: unknown) => error
    );
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.stdout.emit("data", Buffer.alloc(CLI_STDOUT_MAX_BYTES + 1));
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGTERM");
    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS);
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");
    expect(await outcome).toMatchObject({ code: "output_too_large" });
  });
});

describe("claude CLI abort", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("on abort: SIGTERM to the process group, then SIGKILL after the grace period", async () => {
    vi.useFakeTimers();
    const child = makeWedgedGroupChild();
    spawnMock.mockReturnValue(child);
    const groupKill = spyOnGroupSignals(child);
    const controller = new AbortController();

    const pending = sendPromptViaCli("system", "user", "/repo", {
      signal: controller.signal,
    });

    // The child is alive and producing nothing — exactly the wedged-audit shape.
    expect(groupKill).not.toHaveBeenCalled();

    controller.abort();

    const rejected = expect(pending).rejects.toBeInstanceOf(AuditCanceledError);
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGTERM");
    expect(groupKill).not.toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");

    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS - 1);
    expect(groupKill).not.toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");

    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");
  });

  it("on timeout: the same ladder, and the timeout error", async () => {
    vi.useFakeTimers();
    const child = makeWedgedGroupChild();
    spawnMock.mockReturnValue(child);
    const groupKill = spyOnGroupSignals(child);

    const pending = sendPromptViaCli("system", "user", "/repo", { timeoutMs: 1_000 });
    const rejected = expect(pending).rejects.toThrow("Claude CLI timeout after 1000ms");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGTERM");
    expect(groupKill).not.toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");

    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS);
    await rejected;
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);

    await expect(
      sendPromptViaCli("system", "user", "/repo", {
        signal: AbortSignal.abort(),
      })
    ).rejects.toThrow(/abort|cancel/i);

    // Nothing should have been spawned for an already-canceled run.
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("codex CLI abort", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // The client resolves the repo's realpath and makes its temp dir before it
  // spawns, so the repo has to exist: the cases pass the OS temp dir.

  /** The temp dir the client passed to the CLI for its last message. */
  function outputDirOf(args: string[]): string {
    return dirname(args[args.indexOf("--output-last-message") + 1]);
  }

  it("keeps the output directory until the last writer stops, even if the leader exits", async () => {
    vi.useFakeTimers();
    const child = makeWedgedGroupChild();
    spawnMock.mockReturnValue(child);
    spyOnGroupSignals(child);
    const controller = new AbortController();
    const pending = sendPromptViaCodexCli("system", "user", tmpdir(), {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    const outputDir = outputDirOf(spawnMock.mock.calls[0][1]);
    controller.abort();
    const rejected = expect(pending).rejects.toBeInstanceOf(AuditCanceledError);
    child.emit("exit", null, "SIGTERM");
    child.emit("close", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS - 1);
    expect(existsSync(outputDir)).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    await vi.waitFor(() => expect(existsSync(outputDir)).toBe(false));
  });

  it("on abort: SIGTERM to the process group, then SIGKILL after the grace period", async () => {
    vi.useFakeTimers();
    const child = makeWedgedGroupChild();
    spawnMock.mockReturnValue(child);
    const groupKill = spyOnGroupSignals(child);
    const controller = new AbortController();

    const pending = sendPromptViaCodexCli("system", "user", tmpdir(), {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    expect(groupKill).not.toHaveBeenCalled();

    controller.abort();

    const rejected = expect(pending).rejects.toBeInstanceOf(AuditCanceledError);
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGTERM");
    expect(groupKill).not.toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");
    // The child can still write its last message: the dir stays until the exit.
    const outputDir = outputDirOf(spawnMock.mock.calls[0][1]);
    expect(existsSync(outputDir)).toBe(true);

    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS - 1);
    expect(groupKill).not.toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");

    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");
    await vi.waitFor(() => expect(existsSync(outputDir)).toBe(false));
  });

  it("on timeout: the same ladder, and the timeout error", async () => {
    vi.useFakeTimers();
    const child = makeWedgedGroupChild();
    spawnMock.mockReturnValue(child);
    const groupKill = spyOnGroupSignals(child);

    const pending = sendPromptViaCodexCli("system", "user", tmpdir(), { timeoutMs: 1_000 });
    const rejected = expect(pending).rejects.toThrow("Codex CLI timeout after 1000ms");
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());

    await vi.advanceTimersByTimeAsync(1_000);
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGTERM");
    expect(groupKill).not.toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");

    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS);
    await rejected;
    expect(groupKill).toHaveBeenCalledWith(-FAKE_GROUP_PID, "SIGKILL");
  });

  it("does not spawn when the signal aborts while the call is still setting up", async () => {
    const controller = new AbortController();

    const pending = sendPromptViaCodexCli("system", "user", tmpdir(), {
      signal: controller.signal,
    });
    // The client is still resolving the repo path and making its temp dir.
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(AuditCanceledError);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

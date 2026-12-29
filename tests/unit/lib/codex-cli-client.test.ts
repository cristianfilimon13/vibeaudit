import { EventEmitter } from "events";
import { homedir } from "os";
import { join } from "path";
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockSpawn = vi.hoisted(() => vi.fn());
const mockMkdtemp = vi.hoisted(() => vi.fn());
const mockReadFile = vi.hoisted(() => vi.fn());
const mockRealpath = vi.hoisted(() => vi.fn());
const mockRm = vi.hoisted(() => vi.fn());
const mockExistsSync = vi.hoisted(() => vi.fn());

// The real scrub: the preview test checks what reaches the error and the logs.
vi.mock("@/lib/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logger")>();
  return {
    log: {
      warn: vi.fn(),
      apiCall: vi.fn(),
      apiError: vi.fn(),
    },
    scrubSecretsFromText: actual.scrubSecretsFromText,
  };
});

vi.mock("child_process", () => ({
  default: { spawn: mockSpawn },
  spawn: mockSpawn,
}));

vi.mock("fs", () => ({
  default: { existsSync: mockExistsSync },
  existsSync: mockExistsSync,
}));

vi.mock("fs/promises", () => ({
  default: {
    mkdtemp: mockMkdtemp,
    readFile: mockReadFile,
    realpath: mockRealpath,
    rm: mockRm,
  },
  mkdtemp: mockMkdtemp,
  readFile: mockReadFile,
  realpath: mockRealpath,
  rm: mockRm,
}));

import { log } from "@/lib/logger";
import type { ClaudeResponse } from "@/lib/audit/claude-client";
import {
  CodexModelRefusedError,
  sendPromptViaCodexCli,
  parseCodexJsonlEvents,
} from "@/lib/audit/codex-cli-client";
import { CLI_STDOUT_MAX_BYTES } from "@/lib/audit/cli-process";

// What realpath("/repo") resolves to: a different path, as for a symlinked clone.
const REAL_REPO = "/srv/clones/real-repo";
const OUTPUT_DIR = "/tmp/vibeaudit-codex-test";

type FakeChild = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
};

/** A child that does not exit on its own; the test emits `exit` when it wants. */
function createHangingChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.kill = vi.fn();
  return child;
}

function createChildProcess(closeCode = 0, stdout = "codex progress") {
  const child = createHangingChild();

  // As a real process: `exit` first, then `close` once stdio is drained.
  setTimeout(() => {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    child.emit("exit", closeCode, null);
    child.emit("close", closeCode);
  }, 0);

  return child;
}

describe("sendPromptViaCodexCli", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CODEX_CLI_PATH;
    delete process.env.CODEX_CLI_MODEL;
    delete process.env.CODEX_CLI_REASONING_EFFORT;
    mockMkdtemp.mockResolvedValue(OUTPUT_DIR);
    mockRealpath.mockResolvedValue(REAL_REPO);
    mockReadFile.mockResolvedValue("# Codex audit report");
    mockRm.mockResolvedValue(undefined);
    mockSpawn.mockReturnValue(createChildProcess());
    mockExistsSync.mockReturnValue(false);
  });

  it("runs Codex CLI in read-only non-interactive mode and returns the last message", async () => {
    const response = await sendPromptViaCodexCli(
      "system prompt",
      "user prompt",
      "/repo",
      { timeoutMs: 123_000 }
    );

    expect(response.content).toBe("# Codex audit report");
    expect(response.model).toBe("codex:default");
    // No JSONL events in the default stub — telemetry stays zeroed
    expect(response.tokensUsed).toBe(0);

    const [cliPath, args, options] = mockSpawn.mock.calls[0];
    expect(cliPath).toBe("codex");
    expect(args).toEqual(
      expect.arrayContaining([
        "exec",
        "--cd",
        REAL_REPO,
        "--sandbox",
        "read-only",
        "--config",
        'model_reasoning_effort="high"',
        "--ephemeral",
        "--output-last-message",
        "/tmp/vibeaudit-codex-test/last-message.md",
        "-",
      ])
    );
    // No model name in the code: it stops working when the model is retired.
    expect(args).not.toContain("--model");
    expect(args).not.toContain("--ask-for-approval");
    expect(args).toContain("--json");
    expect(options.cwd).toBe(REAL_REPO);

    const child = mockSpawn.mock.results[0].value;
    expect(child.stdin.write).toHaveBeenCalledWith("system prompt\n\nuser prompt");
    expect(child.stdin.end).toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(mockRm).toHaveBeenCalledWith(OUTPUT_DIR, { recursive: true, force: true })
    );
    // The dir holds the last message: it goes only after the client read it.
    expect(mockReadFile.mock.invocationCallOrder[0]).toBeLessThan(
      mockRm.mock.invocationCallOrder[0]
    );
  });

  it.each(["@default", "run-model"])("uses the run selection %s after an env change", async model => {
    process.env.CODEX_CLI_MODEL = "changed";
    await sendPromptViaCodexCli("system", "user", "/repo", { model });
    const args = mockSpawn.mock.calls[0][1];
    expect(args).not.toContain("changed");
    if (model === "@default") expect(args).not.toContain("--model");
    else expect(args[args.indexOf("--model") + 1]).toBe(model);
  });

  it("honors Codex CLI env overrides", async () => {
    process.env.CODEX_CLI_PATH = "/custom/codex";
    process.env.CODEX_CLI_MODEL = "gpt-5.5";
    process.env.CODEX_CLI_REASONING_EFFORT = "xhigh";
    mockExistsSync.mockImplementation((path: string) => path === "/custom/codex");

    const response = await sendPromptViaCodexCli("system", "user", "/repo");

    const [cliPath, args] = mockSpawn.mock.calls[0];
    expect(cliPath).toBe("/custom/codex");
    expect(args).toEqual(
      expect.arrayContaining([
        "--model",
        "gpt-5.5",
        "--config",
        'model_reasoning_effort="xhigh"',
      ])
    );
    expect(response.model).toBe("codex:gpt-5.5");
  });

  it("lets the caller override reasoning effort (quality-gate calls)", async () => {
    process.env.CODEX_CLI_REASONING_EFFORT = "high";

    await sendPromptViaCodexCli("system", "user", "/repo", { reasoningEffort: "low" });

    const [, args] = mockSpawn.mock.calls[0];
    expect(args).toEqual(
      expect.arrayContaining(["--config", 'model_reasoning_effort="low"'])
    );
  });

  it("falls back to the Codex app binary when it exists", async () => {
    mockExistsSync.mockImplementation(
      (path: string) => path === "/Applications/Codex.app/Contents/Resources/codex"
    );

    await sendPromptViaCodexCli("system", "user", "/repo");

    const [cliPath] = mockSpawn.mock.calls[0];
    expect(cliPath).toBe("/Applications/Codex.app/Contents/Resources/codex");
  });

  it("discovers ~/.local/bin/codex via fallback", async () => {
    const localBin = join(homedir(), ".local/bin/codex");
    mockExistsSync.mockImplementation((path: string) => path === localBin);

    await sendPromptViaCodexCli("system", "user", "/repo");

    const [cliPath] = mockSpawn.mock.calls[0];
    expect(cliPath).toBe(localBin);
  });

  it("falls back to discovery when CODEX_CLI_PATH points to a missing binary", async () => {
    // A stale CODEX_CLI_PATH (e.g. an uninstalled Codex.app) must not be spawned
    // blindly — it should fall through to a binary that actually exists.
    process.env.CODEX_CLI_PATH = "/Applications/Codex.app/Contents/Resources/codex";
    const localBin = join(homedir(), ".local/bin/codex");
    mockExistsSync.mockImplementation((path: string) => path === localBin);

    await sendPromptViaCodexCli("system", "user", "/repo");

    const [cliPath] = mockSpawn.mock.calls[0];
    expect(cliPath).toBe(localBin);
  });

  it("rejects when Codex exits non-zero without usable output", async () => {
    mockReadFile.mockResolvedValue("");
    mockSpawn.mockReturnValue(createChildProcess(2, "short error"));

    await expect(sendPromptViaCodexCli("system", "user", "/repo")).rejects.toThrow(
      "Codex CLI exited with code 2"
    );
  });

  it("captures token usage and turn count from JSONL event stream", async () => {
    const jsonl = [
      '{"type":"thread.started","thread_id":"abc"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"working"}}',
      '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":500,"output_tokens":200,"reasoning_output_tokens":50}}',
      '{"type":"turn.started"}',
      '{"type":"turn.completed","usage":{"input_tokens":300,"cached_input_tokens":200,"output_tokens":80,"reasoning_output_tokens":20}}',
    ].join("\n");
    mockSpawn.mockReturnValue(createChildProcess(0, jsonl));

    const response = await sendPromptViaCodexCli("system", "user", "/repo");

    expect(response.inputTokens).toBe(1300);
    expect(response.outputTokens).toBe(350); // 200 + 50 + 80 + 20
    expect(response.tokensUsed).toBe(1650);
    expect(response.cacheReadInputTokens).toBe(700);
    expect(response.turnCount).toBe(2);
  });

  // The runner refuses an empty answer and asks any other one to prove its end
  // (ADR-47): Codex has no end signal that we verified.
  it.each<[string, string, number, string, ClaudeResponse["completion"]]>([
    [
      "a report and the events of a completed turn",
      "# Codex audit report",
      0,
      '{"type":"turn.started"}\n{"type":"turn.completed","usage":{}}',
      { state: "unknown" },
    ],
    ["a report and no events", "# Codex audit report", 0, "", { state: "unknown" }],
    [
      "a non-zero exit with text",
      `# Codex audit report\n${"x".repeat(200)}`,
      1,
      "",
      { state: "unknown" },
    ],
    ["an empty last message", "", 0, "", { state: "interrupted", reason: "empty_answer" }],
    [
      "a last message with only white space",
      " \n",
      0,
      "",
      { state: "interrupted", reason: "empty_answer" },
    ],
  ])("reports how the answer ended for %s", async (_label, lastMessage, code, stdout, completion) => {
    mockReadFile.mockResolvedValue(lastMessage);
    mockSpawn.mockReturnValue(createChildProcess(code, stdout));

    const response = await sendPromptViaCodexCli("system", "user", "/repo");

    expect(response).toMatchObject({ content: lastMessage, completion });
  });

  // The CLI runs inside the audited repo, which is untrusted input. Without
  // the overrides, Codex loads the repo's AGENTS.md as instructions and the
  // model's shell sees the whole worker env.
  describe("isolation from the audited repo", () => {
    const ISOLATION_OVERRIDES = [
      "project_doc_max_bytes=0",
      "shell_environment_policy.inherit=core",
      "skills.include_instructions=false",
      `projects={"${REAL_REPO}"={trust_level="untrusted"}}`,
    ];

    it("passes the four -c overrides and never --trust", async () => {
      await sendPromptViaCodexCli("system", "user", "/repo");

      const [, args] = mockSpawn.mock.calls[0];
      for (const override of ISOLATION_OVERRIDES) {
        const index = args.indexOf(override);
        expect(index, override).toBeGreaterThan(0);
        expect(args[index - 1], override).toBe("-c");
      }
      expect(args).not.toContain("--trust");
    });

    it("marks the repo's realpath untrusted and runs there", async () => {
      await sendPromptViaCodexCli("system", "user", "/repo");

      expect(mockRealpath).toHaveBeenCalledWith("/repo");
      const [, args, options] = mockSpawn.mock.calls[0];
      expect(args).toContain(`projects={"${REAL_REPO}"={trust_level="untrusted"}}`);
      expect(args.some((arg: string) => arg.includes('"/repo"'))).toBe(false);
      expect(args[args.indexOf("--cd") + 1]).toBe(REAL_REPO);
      expect(options.cwd).toBe(REAL_REPO);
    });

    it("starts Codex without the worker's secrets in its env", async () => {
      // Precondition: the parent has them (tests/setup.ts sets both).
      expect(process.env.DATABASE_URL).toBeTruthy();
      expect(process.env.AUTH_SECRET).toBeTruthy();

      await sendPromptViaCodexCli("system", "user", "/repo");

      const [, , options] = mockSpawn.mock.calls[0];
      expect(options.env).not.toHaveProperty("DATABASE_URL");
      expect(options.env).not.toHaveProperty("AUTH_SECRET");
      expect(options.env.PATH).toBe(process.env.PATH);
      expect(options.detached).toBe(true);
    });
  });

  // The child writes --output-last-message into the temp dir until it exits.
  // The dir used to go the moment a timeout or a cancel rejected the call,
  // while the child was still running.
  describe("temp output dir", () => {
    it.each(["timeout", "abort"] as const)(
      "keeps the dir until the child exits (%s)",
      async (stop) => {
        const child = createHangingChild();
        mockSpawn.mockReturnValue(child);
        const controller = new AbortController();

        const pending = sendPromptViaCodexCli("system", "user", "/repo", {
          timeoutMs: stop === "timeout" ? 5 : 60_000,
          signal: controller.signal,
        });
        if (stop === "abort") {
          await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
          controller.abort();
        }

        const rejected = expect(pending).rejects.toThrow(
          stop === "timeout" ? "Codex CLI timeout after 5ms" : "Codex CLI call canceled"
        );
        // The child got SIGTERM but has not exited: it can still write.
        await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith("SIGTERM"));
        expect(mockRm).not.toHaveBeenCalled();

        child.emit("exit", null, "SIGTERM");
        await rejected;

        await vi.waitFor(() =>
          expect(mockRm).toHaveBeenCalledWith(OUTPUT_DIR, { recursive: true, force: true })
        );
      }
    );

    it("removes the dir when the spawn fails", async () => {
      const child = createHangingChild();
      mockSpawn.mockReturnValue(child);
      setTimeout(() => child.emit("error", new Error("spawn codex ENOENT")), 0);

      await expect(sendPromptViaCodexCli("system", "user", "/repo")).rejects.toThrow(
        "spawn codex ENOENT"
      );
      await vi.waitFor(() =>
        expect(mockRm).toHaveBeenCalledWith(OUTPUT_DIR, { recursive: true, force: true })
      );
    });

    it("logs a warning when the dir cannot be removed", async () => {
      mockRm.mockRejectedValue(new Error("EBUSY"));

      await sendPromptViaCodexCli("system", "user", "/repo");

      await vi.waitFor(() =>
        expect(vi.mocked(log.warn)).toHaveBeenCalledWith(
          expect.stringContaining("temp output dir"),
          expect.objectContaining({ dir: OUTPUT_DIR, error: "EBUSY" })
        )
      );
    });
  });

  describe("output from the spawn helper", () => {
    it("saves no session: the argv keeps --ephemeral", async () => {
      await sendPromptViaCodexCli("system", "user", "/repo");

      const [, args] = mockSpawn.mock.calls[0];
      expect(args).toContain("--ephemeral");
    });

    it("puts the masked stderr in the error and the logs of a failed run", async () => {
      mockReadFile.mockResolvedValue("");
      const child = createHangingChild();
      mockSpawn.mockReturnValue(child);
      setTimeout(() => {
        child.stderr.emit("data", Buffer.from("login failed for sk-pri"));
        child.stderr.emit("data", Buffer.from("vate1234567890\n"));
        child.emit("exit", 1, null);
        child.emit("close", 1, null);
      }, 0);

      await expect(sendPromptViaCodexCli("system", "user", "/repo")).rejects.toThrow(
        "Codex CLI exited with code 1: login failed for sk-***REDACTED***"
      );
      const logged = JSON.stringify([
        vi.mocked(log.warn).mock.calls,
        vi.mocked(log.apiError).mock.calls,
      ]);
      expect(logged).toContain("login failed for sk-***REDACTED***");
      expect(logged).not.toContain("vate1234567890");
    });

    it("rejects with output_too_large when stdout passes the cap, and removes the output dir", async () => {
      const child = createHangingChild();
      mockSpawn.mockReturnValue(child);
      setTimeout(() => {
        child.stdout.emit("data", Buffer.alloc(CLI_STDOUT_MAX_BYTES + 1, "x"));
        child.emit("exit", null, "SIGTERM");
        child.emit("close", null, "SIGTERM");
      }, 0);

      await expect(sendPromptViaCodexCli("system", "user", "/repo")).rejects.toMatchObject({
        code: "output_too_large",
      });
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      // A last message the CLI wrote before the kill is not an answer.
      expect(mockReadFile).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(mockRm).toHaveBeenCalledWith(OUTPUT_DIR, { recursive: true, force: true })
      );
    });

    it("rejects when the CLI closes stdin before the prompt is written", async () => {
      const child = createHangingChild();
      mockSpawn.mockReturnValue(child);
      const rejected = expect(sendPromptViaCodexCli("system", "user", "/repo")).rejects.toThrow(
        "write EPIPE"
      );
      await vi.waitFor(() => expect(child.stdin.end).toHaveBeenCalled());
      child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

      child.emit("exit", null, "SIGTERM");
      await rejected;
      await vi.waitFor(() => expect(mockRm).toHaveBeenCalled());
    });
  });

  // The warnings of a healthy setup always fill stderr, so the cause of a failed
  // run is the event that ended it. The events are those of codex-cli 0.178.0.
  describe("the cause of a failed run", () => {
    const TRUST_WARNING = "warning: Untrusted project-local configuration is disabled.\n";
    const METADATA_WARNING =
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for `gpt-5.4` not found.","severity":"warning"}}';
    const REFUSAL = "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account.";
    const errorEvent = (message: string) => JSON.stringify({ type: "error", message });
    const turnFailed = (message: string) =>
      JSON.stringify({ type: "turn.failed", error: { message } });

    async function failedRun(...events: string[]): Promise<Error> {
      mockReadFile.mockResolvedValue("");
      const child = createHangingChild();
      mockSpawn.mockReturnValue(child);
      setTimeout(() => {
        child.stderr.emit("data", Buffer.from(TRUST_WARNING));
        child.stdout.emit("data", Buffer.from(events.join("\n")));
        child.emit("exit", 1, null);
        child.emit("close", 1, null);
      }, 0);
      const caught: unknown = await sendPromptViaCodexCli("system", "user", "/repo").catch(
        (error: unknown) => error
      );
      expect(caught).toBeInstanceOf(Error);
      return caught as Error;
    }

    it("never treats a long JSONL error stream as the missing last message", async () => {
      mockReadFile.mockRejectedValueOnce(new Error("ENOENT"));
      const error = await failedRun(METADATA_WARNING, errorEvent(REFUSAL), turnFailed(REFUSAL));
      expect(error).toBeInstanceOf(CodexModelRefusedError);
    });

    it("is the message of turn.failed, in the error and in the log", async () => {
      const error = await failedRun(
        METADATA_WARNING,
        '{"type":"turn.started"}',
        errorEvent("Reconnecting... 1/5"),
        turnFailed("You've hit your usage limit.")
      );

      expect(error.message).toBe("Codex CLI exited with code 1: You've hit your usage limit.");
      expect(vi.mocked(log.apiError)).toHaveBeenCalledWith(
        "Codex CLI",
        "exec",
        error,
        expect.objectContaining({ failure: "You've hit your usage limit." })
      );
    });

    it("is the last error event when no turn failed", async () => {
      const error = await failedRun(errorEvent("Reconnecting... 1/5"), errorEvent("stream closed"));

      expect(error.message).toBe("Codex CLI exited with code 1: stream closed");
    });

    it("is never a warning item: stderr comes next", async () => {
      const error = await failedRun(METADATA_WARNING);

      expect(error.message).toContain("Untrusted project-local configuration is disabled");
      expect(error.message).not.toContain("Model metadata");
    });

    it("has its secrets masked before the cut", async () => {
      const error = await failedRun(
        turnFailed(`${"x".repeat(150)} postgres://audit:${"p".repeat(450)}@db.internal:5432/app`)
      );

      expect(error.message).toContain("***REDACTED***");
      expect(error.message).not.toContain("pppppppppp");
      expect(JSON.stringify(vi.mocked(log.apiError).mock.calls)).not.toContain("pppppppppp");
    });

    it.each([
      ["the configured model", "gpt-5.4", 'the model "gpt-5.4"'],
      ["the default model when none is configured", undefined, "its default model"],
      ["a bracketed name", "gpt[1m]", 'the model "gpt[1m]"'],
    ])("a refused model gives a public message with %s", async (_what, configured, named) => {
      if (configured) process.env.CODEX_CLI_MODEL = configured;

      const error = await failedRun(METADATA_WARNING, errorEvent(REFUSAL), turnFailed(REFUSAL));

      expect(error).toBeInstanceOf(CodexModelRefusedError);
      expect(error.message).toBe(`Codex CLI exited with code 1: ${REFUSAL}`);
      expect((error as CodexModelRefusedError).publicMessage).toBe(
        `Codex refused ${named} on this account. Choose a different model in Settings → Integrations.`
      );
    });

    it("does not echo arbitrary text in the public message", () => {
      const error = new CodexModelRefusedError(REFUSAL, "gpt <b>5</b>");
      expect(error.publicMessage).toBe(
        "Codex refused the configured model on this account. Choose a different model in Settings → Integrations."
      );
    });

    it("any other failure has no public message", async () => {
      expect(await failedRun(turnFailed("open /srv/private/repo: denied"))).not.toHaveProperty(
        "publicMessage"
      );
    });
  });

  // The preview is a cut of stdout, which can echo repo secrets. Scrub the
  // whole output first, then cut: a connection string cut before its `@` no
  // longer matches, and the user and password would leak.
  it("masks a connection string that crosses character 600 of stdout", async () => {
    const password = "p".repeat(450);
    const connection = `postgres://audit:${password}@db.internal:5432/app`;
    // It starts inside the 200-character preview; its `@` is past character 600.
    const stdout = `${"x".repeat(149)} ${connection}`;
    expect(stdout.indexOf(connection)).toBeLessThan(200);
    expect(stdout.indexOf("@")).toBeGreaterThan(600);

    mockReadFile.mockResolvedValue("");
    mockSpawn.mockReturnValue(createChildProcess(2, stdout));

    const error = await sendPromptViaCodexCli("system", "user", "/repo").catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("Codex CLI exited with code 2");
    expect(message).toContain("***REDACTED***");
    expect(message).not.toContain("pppppppppp");
    const logged = JSON.stringify([
      vi.mocked(log.warn).mock.calls,
      vi.mocked(log.apiError).mock.calls,
    ]);
    expect(logged).toContain("***REDACTED***");
    expect(logged).not.toContain("pppppppppp");
  });
});

describe("parseCodexJsonlEvents", () => {
  it("returns zeroed telemetry for empty input", () => {
    expect(parseCodexJsonlEvents("")).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      tokensUsed: 0,
      turnCount: 0,
    });
  });

  it("ignores non-JSON lines (info/error stderr noise)", () => {
    const stream = [
      "Reading prompt from stdin...",
      "ERROR rmcp::transport::worker: worker quit",
      '{"type":"turn.started"}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}',
    ].join("\n");
    const t = parseCodexJsonlEvents(stream);
    expect(t.turnCount).toBe(1);
    expect(t.inputTokens).toBe(10);
    expect(t.outputTokens).toBe(5);
  });

  it("rolls reasoning tokens into outputTokens", () => {
    const stream =
      '{"type":"turn.completed","usage":{"input_tokens":0,"output_tokens":7,"reasoning_output_tokens":3}}';
    expect(parseCodexJsonlEvents(stream).outputTokens).toBe(10);
  });
});

import { EventEmitter } from "events";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockSpawn = vi.hoisted(() => vi.fn());

// The real scrub: the preview tests check what reaches the log calls.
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

import { log } from "@/lib/logger";
import { sendPromptViaCli, parseCliJsonOutput } from "@/lib/audit/claude-cli-client";
import type { ClaudeResponse } from "@/lib/audit/claude-client";
import { CLI_STDOUT_MAX_BYTES } from "@/lib/audit/cli-process";

function createChildProcess() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.kill = vi.fn();

  setTimeout(() => {
    child.stdout.emit("data", Buffer.from("# Audit report"));
    child.emit("close", 0);
  }, 0);

  return child;
}

describe("sendPromptViaCli", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSpawn.mockReturnValue(createChildProcess());
  });

  it("passes the bracketed model snapshot as a single argument", async () => {
    await sendPromptViaCli("system", "user", "/repo", { model: "opus[1m]" });
    const [, args] = mockSpawn.mock.calls[0];
    expect(args[args.indexOf("--model") + 1]).toBe("opus[1m]");
  });

  it("does not allow Bash when running read-only audits", async () => {
    await sendPromptViaCli("system", "user", "/repo");

    const [, args] = mockSpawn.mock.calls[0];
    const toolsIndex = args.indexOf("--tools");
    const disallowedIndex = args.indexOf("--disallowedTools");

    expect(args[toolsIndex + 1]).not.toContain("Bash");
    expect(args.slice(disallowedIndex + 1)).toContain("Bash");
    expect(args.slice(disallowedIndex + 1)).toEqual(
      expect.arrayContaining(["Write", "Edit", "MultiEdit", "NotebookEdit"])
    );
  });

  // Without --strict-mcp-config the CLI loads every MCP server of the user's
  // Claude Code config. --tools leaves out ToolSearch, so the CLI cannot defer
  // their tools and sends every schema inline: one large server (116 tools,
  // about 360k tokens) filled the context on its own and the audit died with
  // "Autocompact is thrashing". With no --mcp-config, the CLI loads none.
  it.each([
    ["the default audit tools", undefined],
    ["no tools", [] as string[]],
  ])("loads no MCP server with %s", async (_label, tools) => {
    await sendPromptViaCli("system", "user", "/repo", tools ? { tools } : undefined);

    const [, args] = mockSpawn.mock.calls[0];
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--mcp-config");
  });

  describe("CLAUDE_CONFIG_DIR", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("passes the configured CLAUDE_CONFIG_DIR through to the CLI", async () => {
      vi.stubEnv("CLAUDE_CONFIG_DIR", "/custom/claude-config");

      await sendPromptViaCli("system", "user", "/repo");

      const [, , opts] = mockSpawn.mock.calls[0];
      expect(opts.env.CLAUDE_CONFIG_DIR).toBe("/custom/claude-config");
    });

    // Unset means "the CLI's own default login" (~/.claude). Forcing any
    // directory — even the default path spelled out — points the CLI at a
    // different credential store and it reports "Not logged in".
    it("leaves CLAUDE_CONFIG_DIR out of the child env when it is not configured", async () => {
      vi.stubEnv("CLAUDE_CONFIG_DIR", "");

      await sendPromptViaCli("system", "user", "/repo");

      const [, , opts] = mockSpawn.mock.calls[0];
      expect(opts.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    });
  });

  // The CLI runs inside the audited repo, which is untrusted input. A hook in a
  // committed .claude/settings.json runs in `-p` mode without a trust prompt,
  // and it used to see the whole worker env.
  describe("isolation from the audited repo", () => {
    it("starts the CLI without the worker's secrets in its env", async () => {
      // Precondition: the parent has them (tests/setup.ts sets both).
      expect(process.env.DATABASE_URL).toBeTruthy();
      expect(process.env.AUTH_SECRET).toBeTruthy();

      await sendPromptViaCli("system", "user", "/repo");

      const [, , opts] = mockSpawn.mock.calls[0];
      expect(opts.env).not.toHaveProperty("DATABASE_URL");
      expect(opts.env).not.toHaveProperty("AUTH_SECRET");
      expect(opts.env.ANTHROPIC_API_KEY).toBe("");
    });

    it.each([
      ["the default audit tools", undefined],
      ["no tools", [] as string[]],
    ])("loads only the operator's user settings with %s", async (_label, tools) => {
      await sendPromptViaCli("system", "user", "/repo", tools ? { tools } : undefined);

      const [, args] = mockSpawn.mock.calls[0];
      const index = args.indexOf("--setting-sources");
      expect(index).toBeGreaterThan(-1);
      expect(args[index + 1]).toBe("user");
      expect(args).toContain("--strict-mcp-config");
    });

    it("starts the CLI in its own process group, in the repo", async () => {
      await sendPromptViaCli("system", "user", "/repo");

      const [, , opts] = mockSpawn.mock.calls[0];
      expect(opts.detached).toBe(true);
      expect(opts.cwd).toBe("/repo");
    });
  });

  it("defaults to Read,Grep,Glob,LS when no tools option is given", async () => {
    await sendPromptViaCli("system", "user", "/repo");

    const [, args] = mockSpawn.mock.calls[0];
    const toolsIndex = args.indexOf("--tools");
    expect(args[toolsIndex + 1]).toBe("Read,Grep,Glob,LS");
  });

  // Option A+: once the reviewer builds its own deterministic
  // evidence, the snippet is the sole evidence and the model no longer needs
  // (or should have) filesystem tools — `--tools ""` is the CLI's documented
  // way to disable every tool.
  it("passes --tools \"\" and omits --disallowedTools when tools is an empty array", async () => {
    await sendPromptViaCli("system", "user", "/repo", { tools: [] });

    const [, args] = mockSpawn.mock.calls[0];
    const toolsIndex = args.indexOf("--tools");
    expect(args[toolsIndex + 1]).toBe("");
    expect(args).not.toContain("--disallowedTools");
  });

  it("requests JSON output format", async () => {
    await sendPromptViaCli("system", "user", "/repo");
    const [, args] = mockSpawn.mock.calls[0];
    const fmtIndex = args.indexOf("--output-format");
    expect(args[fmtIndex + 1]).toBe("json");
  });

  // A saved session is a copy of the audited code on the worker's disk, and
  // nothing in the app ever resumes one.
  it.each([
    ["the default audit tools", undefined],
    ["no tools", [] as string[]],
  ])("saves no session to disk with %s", async (_label, tools) => {
    await sendPromptViaCli("system", "user", "/repo", tools ? { tools } : undefined);

    const [, args] = mockSpawn.mock.calls[0];
    expect(args).toContain("--no-session-persistence");
  });

  it("rejects with the real message when the envelope reports is_error", async () => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
    child.kill = vi.fn();
    // Mirror the real failure: a LONG (>200 char) envelope so the client's
    // "non-zero exit but has output, use it" branch is taken — that's exactly
    // the path that used to swallow the error and pass the message off as content.
    const envelope = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: null,
      result:
        "Claude Fable 5 is currently unavailable. Learn more: https://www.anthropic.com/news/fable",
      stop_reason: "stop_sequence",
      session_id: "00000000-0000-0000-0000-000000000000",
      num_turns: 1,
      usage: { input_tokens: 2, output_tokens: 12, cache_read_input_tokens: 0 },
      modelUsage: { "claude-fable-5": { outputTokens: 12 } },
    });
    setTimeout(() => {
      child.stdout.emit("data", Buffer.from(envelope));
      child.emit("close", 1);
    }, 0);
    mockSpawn.mockReturnValue(child);

    // A non-zero exit that carries an is_error envelope (unavailable model, API
    // error) must surface as a thrown error — NOT be passed off as usable content,
    // which downstream would only fail to parse with a generic message.
    await expect(sendPromptViaCli("system", "user", "/repo")).rejects.toThrow(
      /Fable 5 is currently unavailable/
    );
  });

  it.each([
    ["an API key", "Request failed for sk-ant-private123", "Request failed for sk-***REDACTED***"],
    [
      "a key crossing the preview boundary",
      `${"x".repeat(179)} sk-ant-${"A".repeat(100)}`,
      `${"x".repeat(179)} sk-***REDACTED***`,
    ],
    [
      "connection credentials whose delimiter is beyond the preview boundary",
      `${"x".repeat(149)} postgres://alice:${"P".repeat(100)}@private.internal/db`,
      `${"x".repeat(149)} postgres://***REDACTED***@***REDACTED***/db`.slice(0, 200),
    ],
  ])("redacts %s before capping an error envelope's message", async (_label, result, expected) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
    child.kill = vi.fn();
    setTimeout(() => {
      child.stdout.emit("data", Buffer.from(JSON.stringify({ is_error: true, result })));
      child.emit("close", 0);
    }, 0);
    mockSpawn.mockReturnValue(child);

    await expect(sendPromptViaCli("system", "user", "/repo")).rejects.toThrow(
      `Claude CLI reported an error: ${expected}`
    );
    expect(log.apiError).toHaveBeenCalledWith(
      "Claude CLI",
      "exec",
      expect.objectContaining({ message: `Claude CLI reported an error: ${expected}` }),
      expect.any(Object)
    );
  });
});

describe("parseCliJsonOutput", () => {
  it("returns null for non-JSON input", () => {
    expect(parseCliJsonOutput("# Just a markdown report")).toBeNull();
    expect(parseCliJsonOutput("")).toBeNull();
    expect(parseCliJsonOutput("{ not valid json")).toBeNull();
  });

  it("extracts content, tokens, turns and cost from a success envelope", () => {
    const payload = JSON.stringify({
      type: "result",
      subtype: "success",
      duration_ms: 12_345,
      num_turns: 7,
      result: "# Audit report\n\nGrade: B",
      stop_reason: "end_turn",
      total_cost_usd: 0.1234,
      usage: {
        input_tokens: 100,
        output_tokens: 200,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 3000,
      },
      modelUsage: {
        "claude-haiku-4-5-20251001": { outputTokens: 10 },
        "claude-opus-4-7[1m]": { outputTokens: 190 },
      },
    });
    const parsed = parseCliJsonOutput(payload);
    expect(parsed).not.toBeNull();
    expect(parsed!.content).toBe("# Audit report\n\nGrade: B");
    expect(parsed!.inputTokens).toBe(100);
    expect(parsed!.outputTokens).toBe(200);
    expect(parsed!.tokensUsed).toBe(300);
    expect(parsed!.cacheReadInputTokens).toBe(5000);
    expect(parsed!.cacheCreationInputTokens).toBe(3000);
    expect(parsed!.turnCount).toBe(7);
    expect(parsed!.durationMs).toBe(12_345);
    expect(parsed!.costUsd).toBeCloseTo(0.1234);
    expect(parsed!.exhaustedMaxTurns).toBe(false);
    // Picks the model with the most output tokens as primary
    expect(parsed!.model).toBe("claude-opus-4-7[1m]");
  });

  it("flags exhaustedMaxTurns when stop_reason is max_turns", () => {
    const payload = JSON.stringify({
      result: "partial",
      stop_reason: "max_turns",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    expect(parseCliJsonOutput(payload)!.exhaustedMaxTurns).toBe(true);
  });

  it("returns null when there is no `result` field", () => {
    expect(parseCliJsonOutput('{"type":"result","usage":{}}')).toBeNull();
  });

  // A real run's reviewer died here, six times, silently. The CLI
  // was cut off mid tool-loop, so the envelope carried `is_error: true` and NO
  // `result` field at all — and `result` was required before `is_error` was
  // ever read. Every such payload returned null, which made the isError guard
  // in sendPromptViaCli unreachable for precisely the failures it exists to
  // catch: the raw envelope came back as if it were the model's answer.
  it("reports is_error even when the run died before producing a result", () => {
    const payload = JSON.stringify({
      is_error: true,
      stop_reason: "tool_use",
      num_turns: 3,
      duration_api_ms: 22_275,
      total_cost_usd: 1.0895403,
      usage: { input_tokens: 4, output_tokens: 1532, cache_creation_input_tokens: 176_995 },
    });

    const parsed = parseCliJsonOutput(payload);
    expect(parsed).not.toBeNull();
    expect(parsed!.isError).toBe(true);
    // The turn produced no answer — say so rather than inventing content.
    expect(parsed!.content).toBe("");
    // Why it died is the whole diagnosis; it has to survive parsing.
    expect(parsed!.stopReason).toBe("tool_use");
    expect(parsed!.turnCount).toBe(3);
  });
});

describe("sendPromptViaCli — log of an answer with no envelope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Without the JSON envelope, stdout is the answer itself: the model's text,
  // which can also echo secrets of the repo. The log holds its size only.
  it("logs the length of the answer and none of its text", async () => {
    const stdout = `Opening line of the answer. sk-${"A".repeat(497)} ${"y".repeat(200)}`;

    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
    child.kill = vi.fn();
    // Not JSON, so the client hands on the raw output.
    setTimeout(() => {
      child.stdout.emit("data", Buffer.from(stdout));
      child.emit("close", 0);
    }, 0);
    mockSpawn.mockReturnValue(child);

    expect((await sendPromptViaCli("system", "user", "/repo")).content).toBe(stdout);

    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(
      expect.stringContaining("Could not parse JSON output"),
      { stdoutLength: stdout.length }
    );
    const logged = JSON.stringify(Object.values(log).map((method) => vi.mocked(method).mock.calls));
    expect(logged).not.toContain("Opening line");
    expect(logged).not.toContain("sk-");
  });
});

describe("sendPromptViaCli — output from the spawn helper", () => {
  function createHangingChild() {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
    child.kill = vi.fn();
    mockSpawn.mockReturnValue(child);
    return child;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("writes the whole prompt to stdin and ends it", async () => {
    const child = createHangingChild();
    const pending = sendPromptViaCli("system", "user", "/repo");
    child.stdout.emit("data", Buffer.from("# Audit report"));
    child.emit("close", 0, null);

    expect((await pending).content).toBe("# Audit report");
    expect(child.stdin.write).toHaveBeenCalledWith("system\n\nuser");
    expect(child.stdin.end).toHaveBeenCalledTimes(1);
  });

  // The runner refuses an answer that the CLI did not end (ADR-47).
  it.each<[string, Record<string, unknown>, ClaudeResponse["completion"]]>([
    ["a final stop reason", { result: "# Report", stop_reason: "end_turn" }, { state: "complete" }],
    [
      "the token limit",
      { result: "# Report", stop_reason: "max_tokens" },
      { state: "interrupted", reason: "token_limit" },
    ],
    [
      "a refusal",
      { result: "I cannot help.", stop_reason: "refusal" },
      { state: "interrupted", reason: "refusal" },
    ],
    [
      "the turn limit in stop_reason",
      { result: "# Report", stop_reason: "max_turns" },
      { state: "interrupted", reason: "max_turns" },
    ],
    [
      "the turn limit in terminal_reason, before a final stop reason",
      { result: "# Report", stop_reason: "end_turn", terminal_reason: "max_turns" },
      { state: "interrupted", reason: "max_turns" },
    ],
    [
      "a blank result, before a final stop reason",
      { result: " \n", stop_reason: "end_turn" },
      { state: "interrupted", reason: "empty_answer" },
    ],
    ["no stop reason", { result: "# Report" }, { state: "unknown" }],
    ["a stop reason nobody mapped", { result: "# Report", stop_reason: "new" }, { state: "unknown" }],
    [
      "an empty result",
      { result: "", stop_reason: "end_turn" },
      { state: "interrupted", reason: "empty_answer" },
    ],
    [
      "a refusal and an empty result",
      { result: "", stop_reason: "refusal" },
      { state: "interrupted", reason: "refusal" },
    ],
    [
      "the turn limit and an empty result",
      { result: "", stop_reason: "end_turn", terminal_reason: "max_turns" },
      { state: "interrupted", reason: "max_turns" },
    ],
  ])("reports how the answer ended for an envelope with %s", async (_label, envelope, completion) => {
    const child = createHangingChild();
    const pending = sendPromptViaCli("system", "user", "/repo");
    child.stdout.emit("data", Buffer.from(JSON.stringify(envelope)));
    child.emit("close", 0, null);

    // Never the envelope itself: it is not a text of the model.
    expect(await pending).toMatchObject({ content: envelope.result, completion });
  });

  it.each<[string, string, number, ClaudeResponse["completion"]]>([
    ["text and no envelope", "# Audit report", 0, { state: "unknown" }],
    ["a non-zero exit and no envelope", `# Audit report\n${"x".repeat(200)}`, 1, { state: "unknown" }],
    ["no output", "", 0, { state: "interrupted", reason: "empty_answer" }],
  ])("reports how the answer ended for %s", async (_label, stdout, code, completion) => {
    const child = createHangingChild();
    const pending = sendPromptViaCli("system", "user", "/repo");
    child.stdout.emit("data", Buffer.from(stdout));
    child.emit("close", code, null);

    expect(await pending).toMatchObject({ content: stdout, completion });
  });

  it("puts the masked stderr in the error and the logs of a failed run", async () => {
    const child = createHangingChild();
    const pending = sendPromptViaCli("system", "user", "/repo");
    child.stderr.emit("data", Buffer.from("login failed for sk-ant-pri"));
    child.stderr.emit("data", Buffer.from("vate1234567890\n"));
    child.emit("close", 1, null);

    await expect(pending).rejects.toThrow(
      "Claude CLI exited with code 1: login failed for sk-***REDACTED***"
    );
    const logged = JSON.stringify([
      vi.mocked(log.warn).mock.calls,
      vi.mocked(log.apiError).mock.calls,
    ]);
    expect(logged).toContain("login failed for sk-***REDACTED***");
    expect(logged).not.toContain("vate1234567890");
  });

  it("rejects with output_too_large when stdout passes the cap", async () => {
    const child = createHangingChild();
    const pending = sendPromptViaCli("system", "user", "/repo");
    child.stdout.emit("data", Buffer.alloc(CLI_STDOUT_MAX_BYTES + 1, "x"));
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    child.emit("exit", null, "SIGTERM");
    child.emit("close", null, "SIGTERM");

    await expect(pending).rejects.toMatchObject({ code: "output_too_large" });
  });

  it("rejects when the CLI closes stdin before the prompt is written", async () => {
    const child = createHangingChild();
    const pending = sendPromptViaCli("system", "user", "/repo");
    const rejected = expect(pending).rejects.toThrow("write EPIPE");
    child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

    child.emit("exit", null, "SIGTERM");
    await rejected;
  });
});

describe("sendPromptViaCli — a run that dies mid tool-loop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects instead of passing the CLI envelope off as the model's answer", async () => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
    child.kill = vi.fn();

    // The exact shape that reviewer produced: max-turns reached while the
    // model was still calling tools. Over 200 chars and a non-zero exit, so the
    // "non-zero exit but has output, using it" branch is taken — the caller
    // then received this JSON as `content` and only failed much later, with a
    // message blaming the model's output shape for a turn that never answered.
    const envelope = JSON.stringify({
      is_error: true,
      stop_reason: "tool_use",
      num_turns: 3,
      session_id: "b9f7cdd4-4dcb-4b14-b13a-c848b9ce7fdb",
      duration_api_ms: 22_275,
      total_cost_usd: 1.0895403,
      usage: {
        input_tokens: 4,
        output_tokens: 1532,
        cache_creation_input_tokens: 176_995,
        cache_read_input_tokens: 6271,
      },
      modelUsage: { "claude-sonnet-4-6": { outputTokens: 1532 } },
    });
    setTimeout(() => {
      child.stdout.emit("data", Buffer.from(envelope));
      child.emit("close", 1);
    }, 0);
    mockSpawn.mockReturnValue(child);

    // The message has to name the cause. "Claude CLI reported an error:" with
    // an empty tail would be no more useful than the silence it replaces.
    await expect(sendPromptViaCli("system", "user", "/repo")).rejects.toThrow(
      /tool_use/
    );
  });
});

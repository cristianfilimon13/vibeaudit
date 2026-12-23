import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditDomain, AuditEngine } from "@/generated/prisma";
import { dbClient } from "../setup";
import { auditLedger, seedAuditRun, syntheticReport, type SeededAuditRun } from "../helpers/audit-run";

// What each engine says about the end of its answer, and what the runner does
// with it (ADR-47): the real `runAudit`, the real adapter of every engine, the
// parser and the transaction. Only the transport is fake: the two provider SDKs
// are mocked, and two scripts stand in for the CLIs.

/** One turn of a model behind an API. A turn with `tool` asks to read a file. */
interface Turn {
  text?: string;
  /** The stop reason of the provider. Left out: the provider sends none. */
  stop?: string;
  tool?: true;
}

/** What a CLI does before it exits. */
interface CliReply {
  stdout?: string;
  /** The file that Codex writes for `--output-last-message`. */
  lastMessage?: string;
  exitCode?: number;
}

type Reply = Turn[] | CliReply;

// The config loads the env file of the developer, so real keys can be here. This
// runs before the first import of the app: from then on the process holds only
// fake keys, fake CLIs and a `fetch` that throws.
const harness = await vi.hoisted(async () => {
  const { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { scrubProcessEnv } = await import("../../scrubbed-env");

  const restoreEnv = await scrubProcessEnv();
  const dir = mkdtempSync(join(tmpdir(), "vibeaudit-engine-matrix-"));
  const repliesPath = join(dir, "replies.json");
  const callsPath = join(dir, "calls.jsonl");

  /** Reads the prompt, notes the call, then gives the reply of the audited domain. */
  function fakeCli(name: string): string {
    const path = join(dir, name);
    writeFileSync(
      path,
      [
        `#!${process.execPath}`,
        `const fs = require("node:fs");`,
        `let stdin = "";`,
        `process.stdin.setEncoding("utf8");`,
        `process.stdin.on("data", (chunk) => { stdin += chunk; });`,
        `process.stdin.on("end", () => {`,
        `  const domain = /^Domain: (\\w+)$/m.exec(stdin)[1];`,
        `  fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ via: ${JSON.stringify(path)}, domain }) + "\\n");`,
        `  const reply = JSON.parse(fs.readFileSync(${JSON.stringify(repliesPath)}, "utf8"))[domain];`,
        `  if (reply.lastMessage !== undefined) {`,
        `    fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], reply.lastMessage);`,
        `  }`,
        `  process.exitCode = reply.exitCode ?? 0;`,
        `  process.stdout.write(reply.stdout ?? "");`,
        `});`,
        ``,
      ].join("\n"),
    );
    chmodSync(path, 0o755);
    return path;
  }

  const env = {
    // `validateEnv` keeps its first result unless NODE_ENV is "test".
    NODE_ENV: "test",
    ANTHROPIC_API_KEY: "sk-ant-test-not-a-real-key",
    OPENROUTER_API_KEY: "sk-or-v1-test-not-a-real-key",
    CLAUDE_CLI_PATH: fakeCli("claude"),
    CODEX_CLI_PATH: fakeCli("codex"),
    AUDIT_SDK_MAX_TURNS: "2",
  };
  Object.assign(process.env, env);

  const fetch = vi.fn((): never => {
    throw new Error("A test must not use the network");
  });
  vi.stubGlobal("fetch", fetch);

  let replies: Record<string, Reply> = {};
  let apiCalls: { via: string; domain: string }[] = [];

  /** The next turn of the domain that the request audits. */
  function nextTurn(apiKey: string, messages: { role: string; content: unknown }[]): Turn {
    const { content } = messages.find(({ role }) => role === "user")!;
    const text =
      typeof content === "string" ? content : (content as { text: string }[]).map((block) => block.text).join("\n");
    const domain = /^Domain: (\w+)$/m.exec(text)![1];
    apiCalls.push({ via: apiKey, domain });
    const turn = (replies[domain] as Turn[])[messages.filter(({ role }) => role === "assistant").length];
    if (!turn) throw new Error(`The fake model has no turn left for ${domain}`);
    return turn;
  }

  return {
    env,
    fetch,
    nextTurn,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
    /** What the runner got from the adapters. */
    received: [] as { content: string; completion?: AnswerCompletion }[],
    reset(next: Record<string, Reply>) {
      replies = next;
      apiCalls = [];
      writeFileSync(repliesPath, JSON.stringify(next));
      rmSync(callsPath, { force: true });
    },
    /** Every request that left an adapter: the key, or the path of the CLI. */
    calls(): { via: string; domain: string }[] {
      const lines = existsSync(callsPath) ? readFileSync(callsPath, "utf8").trim().split("\n") : [];
      return [...apiCalls, ...lines.map((line) => JSON.parse(line))];
    },
    async close() {
      vi.unstubAllGlobals();
      await restoreEnv();
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

vi.mock("@anthropic-ai/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/sdk")>();
  function FakeAnthropic(this: { messages: unknown }, { apiKey }: { apiKey: string }) {
    this.messages = {
      create: async (body: { model: string; messages: { role: string; content: unknown }[] }) => {
        const { text, stop, tool } = harness.nextTurn(apiKey, body.messages);
        return {
          model: body.model,
          content: [
            ...(text ? [{ type: "text", text }] : []),
            ...(tool ? [{ type: "tool_use", id: "tool-1", name: "Read", input: { path: "src/api.ts" } }] : []),
          ],
          stop_reason: tool ? "tool_use" : stop,
          usage: { input_tokens: 100, output_tokens: 20 },
        };
      },
    };
  }
  // The adapters read the error classes from the constructor.
  Object.setPrototypeOf(FakeAnthropic, actual.default);
  return { ...actual, default: FakeAnthropic };
});
vi.mock("openai", () => ({
  default: function FakeOpenAI(this: { chat: unknown }, { apiKey }: { apiKey: string }) {
    const create = async (body: { model: string; messages: { role: string; content: unknown }[] }) => {
      const { text, stop, tool } = harness.nextTurn(apiKey, body.messages);
      const call = { name: "Read", arguments: JSON.stringify({ path: "src/api.ts" }) };
      return {
        model: body.model,
        choices: [
          {
            finish_reason: tool ? "tool_calls" : stop,
            message: {
              role: "assistant",
              content: text ?? null,
              ...(tool ? { tool_calls: [{ id: "tool-1", type: "function", function: call }] } : {}),
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      };
    };
    this.chat = { completions: { create } };
  },
}));
// The real check, with a note of what the adapter gave to the runner.
vi.mock("@/lib/audit/answer-integrity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit/answer-integrity")>();
  return {
    ...actual,
    checkAnswerEnd: (content: string, completion?: AnswerCompletion) => {
      harness.received.push({ content, completion });
      return actual.checkAnswerEnd(content, completion);
    },
  };
});
vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/logger", async () => ({
  log: harness.log,
  scrubSecretsFromText: (await import("@/lib/log-scrub")).scrubSecretsFromText,
}));
// Redis holds the OpenRouter prices, so no price is read from the network.
vi.mock("@/lib/queue/client", async () => {
  const { defaultOpenRouterModelId } = await import("@/lib/audit/openrouter-models");
  const price = { promptPerToken: "0.000001", completionPerToken: "0.000002" };
  const prices = JSON.stringify({ [defaultOpenRouterModelId()]: price });
  return {
    getRedisConnection: () => ({
      get: async (key: string) => (key === "openrouter:models:pricing" ? prices : null),
      set: async () => "OK",
    }),
  };
});
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: vi.fn() }));
vi.mock("@/lib/audit/graph/fresh", () => ({ ensureGraphFresh: async () => ({ status: "no-graph" }) }));
vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: async () => ({ findings: [], diagnostics: [], results: [] }),
  renderStaticAnalyzerEvidence: () => "",
  findingsForDomain: () => [],
  persistStaticFindingsForResult: async () => 0,
}));
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: async () => {
    throw new Error("phase detection must not run: the project has stored phases");
  },
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: async () => ({ signal: new AbortController().signal, stop: () => undefined }),
  CANCELLATION_POLL_MS: 15_000,
}));

import type { AnswerCompletion, IntegrityReason } from "@/lib/audit/answer-integrity";
import { isFailedDomainResult, publicFailureReason } from "@/lib/audit/domain-failure";
import { runAudit } from "@/lib/audit/runner";
import { validateEnv } from "@/lib/env";

type Interruption = Extract<AnswerCompletion, { state: "interrupted" }>["reason"];
/** The state, or the reason of an interruption. `none`: the adapter gave no answer, it threw. */
type Signal = "complete" | "unknown" | Interruption | "none";
/** `adapter_error`: the failure path of an engine that throws, with its second attempt. */
type Outcome = "certified" | IntegrityReason | "adapter_error";

// Stands in every answer, so that a log line with text from the answer shows.
const MARKER = "marker-from-the-answer";
const DOMAIN: AuditDomain = "SECURITY";
const OTHER_DOMAIN: AuditDomain = "ACCESSIBILITY";

const FINDINGS = [
  { ref: "H-01", title: `Weak session timeout ${MARKER}`, file: "src/session.ts" },
  { ref: "M-01", title: `Verbose error answer ${MARKER}`, file: "src/errors.ts" },
];
/** Two findings and the last section of the report, `## Coverage`. */
const REPORT = syntheticReport({ findings: FINDINGS });
/** The same two findings. The text stops before `## Coverage`. */
const FRAGMENT = syntheticReport({ findings: FINDINGS, coverage: false });
/** The fragment with the marker at its start, where a log preview would cut it. */
const FRAGMENT_WITH_EARLY_MARKER = `${MARKER}\n\n${FRAGMENT}`;
const OTHER_REPORT = syntheticReport({ domain: OTHER_DOMAIN });

const TOOL: Turn = { tool: true };
const CODEX_EVENTS = [
  { type: "turn.started" },
  { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } },
]
  .map((event) => `${JSON.stringify(event)}\n`)
  .join("");

/** The JSON answer of `claude --output-format json`. */
function envelope(result: string, fields: Record<string, unknown> = {}): CliReply {
  return {
    stdout: JSON.stringify({
      type: "result",
      is_error: false,
      result,
      num_turns: 3,
      usage: { input_tokens: 100, output_tokens: 20 },
      ...fields,
    }),
  };
}

const MATRIX: [AuditEngine, answer: string, Reply, Signal, Outcome][] = [
  // claude_api
  ["claude_api", "a complete report", [{ text: REPORT, stop: "end_turn" }], "complete", "certified"],
  ["claude_api", "a cut at the token limit", [{ text: FRAGMENT, stop: "max_tokens" }], "token_limit", "answer_interrupted"],
  ["claude_api", "a refusal after the report", [{ text: REPORT, stop: "refusal" }], "refusal", "answer_refused"],
  ["claude_api", "a refusal with no text", [{ stop: "refusal" }], "refusal", "answer_refused"],
  ["claude_api", "no text", [{ stop: "end_turn" }], "empty_answer", "answer_interrupted"],
  ["claude_api", "no stop reason, a report with its last section", [{ text: REPORT }], "unknown", "certified"],
  ["claude_api", "no stop reason, a fragment", [{ text: FRAGMENT }], "unknown", "end_not_proven"],

  // claude_sdk
  ["claude_sdk", "a complete report", [TOOL, { text: REPORT, stop: "end_turn" }], "complete", "certified"],
  ["claude_sdk", "the turn limit, a report with its last section", [TOOL, { text: REPORT, tool: true }], "max_turns", "answer_interrupted"],
  ["claude_sdk", "a cut at the token limit", [TOOL, { text: FRAGMENT, stop: "max_tokens" }], "token_limit", "answer_interrupted"],
  ["claude_sdk", "a refusal with no text", [TOOL, { stop: "refusal" }], "refusal", "answer_refused"],
  ["claude_sdk", "no text in any turn", [TOOL, { stop: "end_turn" }], "empty_answer", "answer_interrupted"],
  ["claude_sdk", "an empty last turn after a fragment", [{ text: FRAGMENT, tool: true }, { stop: "end_turn" }], "unknown", "end_not_proven"],
  ["claude_sdk", "no stop reason, a report with its last section", [TOOL, { text: REPORT }], "unknown", "certified"],
  ["claude_sdk", "no stop reason, a fragment", [TOOL, { text: FRAGMENT }], "unknown", "end_not_proven"],

  // claude_cli
  ["claude_cli", "a complete report", envelope(REPORT, { stop_reason: "end_turn" }), "complete", "certified"],
  ["claude_cli", "the turn limit, a report with its last section", envelope(REPORT, { terminal_reason: "max_turns" }), "max_turns", "answer_interrupted"],
  ["claude_cli", "no output", {}, "empty_answer", "answer_interrupted"],
  ["claude_cli", "an envelope with an empty result", envelope("", { stop_reason: "end_turn" }), "empty_answer", "answer_interrupted"],
  ["claude_cli", "no stop reason, a report with its last section", envelope(REPORT), "unknown", "certified"],
  ["claude_cli", "no stop reason, a fragment", envelope(FRAGMENT), "unknown", "end_not_proven"],
  ["claude_cli", "no envelope, a fragment", { stdout: FRAGMENT_WITH_EARLY_MARKER }, "unknown", "end_not_proven"],

  // codex_cli: never `complete`, so the last section of the report is the only proof.
  ["codex_cli", "a complete report", { lastMessage: REPORT, stdout: CODEX_EVENTS }, "unknown", "certified"],
  ["codex_cli", "a non-zero exit, a fragment", { lastMessage: FRAGMENT, stdout: CODEX_EVENTS, exitCode: 1 }, "unknown", "end_not_proven"],
  ["codex_cli", "an empty last message", { lastMessage: "", stdout: CODEX_EVENTS }, "empty_answer", "answer_interrupted"],
  // The adapter falls back to stdout, so the events go on as the answer.
  ["codex_cli", "no last message, only events", { stdout: CODEX_EVENTS }, "unknown", "no_report"],
  ["codex_cli", "no events, a report with its last section", { lastMessage: REPORT }, "unknown", "certified"],
  ["codex_cli", "no events, a fragment", { lastMessage: FRAGMENT }, "unknown", "end_not_proven"],

  // openrouter
  ["openrouter", "a complete report", [TOOL, { text: REPORT, stop: "stop" }], "complete", "certified"],
  ["openrouter", "the turn limit, a report with its last section", [TOOL, { text: REPORT, tool: true }], "max_turns", "answer_interrupted"],
  ["openrouter", "a request for tools that names no tool, after the report", [TOOL, { text: REPORT, stop: "tool_calls" }], "not_final", "answer_interrupted"],
  ["openrouter", "a content filter after the report", [TOOL, { text: REPORT, stop: "content_filter" }], "refusal", "answer_refused"],
  ["openrouter", "a provider error after the report", [TOOL, { text: REPORT, stop: "error" }], "process_error", "answer_interrupted"],
  ["openrouter", "a cut at the token limit", [TOOL, { text: FRAGMENT, stop: "length" }], "none", "adapter_error"],
  ["openrouter", "no text in any turn", [TOOL, { stop: "stop" }], "none", "adapter_error"],
  ["openrouter", "an empty last turn after a fragment", [{ text: FRAGMENT, tool: true }, { stop: "stop" }], "unknown", "end_not_proven"],
  ["openrouter", "no finish reason, a report with its last section", [TOOL, { text: REPORT }], "unknown", "certified"],
  ["openrouter", "no finish reason, a fragment", [TOOL, { text: FRAGMENT }], "unknown", "end_not_proven"],
];

/** The credential or the program that a request of each engine must use. */
const VIA: Record<AuditEngine, string> = {
  claude_api: harness.env.ANTHROPIC_API_KEY,
  claude_sdk: harness.env.ANTHROPIC_API_KEY,
  claude_cli: harness.env.CLAUDE_CLI_PATH,
  codex_cli: harness.env.CODEX_CLI_PATH,
  openrouter: harness.env.OPENROUTER_API_KEY,
};

/** A complete answer for the second domain, so one failure stays below the limit of failed domains. */
const OTHER_REPLY: Record<AuditEngine, Reply> = {
  claude_api: [{ text: OTHER_REPORT, stop: "end_turn" }],
  claude_sdk: [{ text: OTHER_REPORT, stop: "end_turn" }],
  claude_cli: envelope(OTHER_REPORT, { stop_reason: "end_turn" }),
  codex_cli: { lastMessage: OTHER_REPORT },
  openrouter: [{ text: OTHER_REPORT, stop: "stop" }],
};

const runs: SeededAuditRun[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  harness.received.length = 0;
});

afterEach(async () => {
  for (const run of runs.splice(0)) await run.cleanup();
});

afterAll(() => harness.close());

async function audit(engine: AuditEngine, reply: Reply): Promise<string> {
  harness.reset({ [DOMAIN]: reply, [OTHER_DOMAIN]: OTHER_REPLY[engine] });
  const run = await seedAuditRun([DOMAIN, OTHER_DOMAIN], { engine });
  runs.push(run);
  await runAudit(run.runId);
  return run.runId;
}

/** The signals that the runner got for the domain under test. */
function signals(): (Signal | undefined)[] {
  return harness.received
    .filter(({ content }) => content.trim() !== OTHER_REPORT.trim())
    .map(({ completion }) => (completion?.state === "interrupted" ? completion.reason : completion?.state));
}

async function liveResult(auditRunId: string) {
  const results = await dbClient.auditResult.findMany({
    where: { auditRunId, deletedAt: null, auditPrompt: { domain: DOMAIN } },
    include: {
      auditPrompt: { select: { domain: true } },
      findings: { where: { deletedAt: null }, orderBy: { findingRef: "asc" } },
    },
  });
  expect(results).toHaveLength(1);
  return results[0];
}

/** Deleted rows too: a rejected answer writes no finding at any moment. */
function storedFindings(auditRunId: string): Promise<number> {
  return dbClient.finding.count({ where: { auditResult: { auditRunId, auditPrompt: { domain: DOMAIN } } } });
}

/** The ledger row of a certified answer. Claude CLI also reports what the call would cost on the API. */
const billed = (engine: AuditEngine, result: AuditDomain) => ({
  result,
  metadata: engine === "claude_cli" ? { equivalentCostUsd: 0 } : null,
});
/** The ledger row of an answer or an attempt that gave no result. */
const lost = (fields: Record<string, string>) => ({
  result: null,
  metadata: expect.objectContaining({ lostWork: true, domain: DOMAIN, ...fields }),
});

describe("the end of an answer on every engine (real adapters, real DB)", { timeout: 30_000 }, () => {
  it("holds only fake keys, fake CLIs and no network", () => {
    const { ANTHROPIC_API_KEY, OPENROUTER_API_KEY, CLAUDE_CLI_PATH, CODEX_CLI_PATH } = harness.env;
    expect(validateEnv()).toMatchObject({ ANTHROPIC_API_KEY, OPENROUTER_API_KEY, CLAUDE_CLI_PATH, CODEX_CLI_PATH });
    // An adapter that does not find the configured CLI looks for an installed one.
    expect([CLAUDE_CLI_PATH, CODEX_CLI_PATH].map((path) => existsSync(path))).toEqual([true, true]);
    expect(() => fetch("https://example.com")).toThrow("A test must not use the network");
  });

  it.each(MATRIX)("%s: %s", async (engine, _answer, reply, signal, outcome) => {
    const runId = await audit(engine, reply);

    // Soft: a red row then shows the wrong signal and what the runner did with it.
    expect.soft(signals()).toEqual(signal === "none" ? [] : [signal]);

    const result = await liveResult(runId);
    if (outcome === "certified") {
      expect(result.findings.map(({ findingRef }) => findingRef)).toEqual(["H-01", "M-01"]);
      expect(result.findingsCompleteAt).toEqual(expect.any(Date));
      expect(result.gradeRefined).toEqual(expect.any(String));
      expect(isFailedDomainResult(result)).toBe(false);
      expect(await auditLedger(runId)).toEqual([billed(engine, OTHER_DOMAIN), billed(engine, DOMAIN)]);
    } else {
      expect(result).toMatchObject({ grade: null, gradeRefined: null, findingsCompleteAt: null });
      expect(isFailedDomainResult(result)).toBe(true);
      expect(await storedFindings(runId)).toBe(0);
    }

    const rejections = harness.log.warn.mock.calls.filter(([text]) => text === "[AuditRunner] Domain answer rejected");
    if (outcome === "certified") {
      expect(rejections).toEqual([]);
    } else if (outcome === "adapter_error") {
      expect(rejections).toEqual([]);
      expect(publicFailureReason(result)).toBe(
        `Domain audit failed. The details are in the server log (run ${runId}).`,
      );
      const attempt = lost({ trigger: "runner_retry" });
      expect(await auditLedger(runId)).toEqual([attempt, attempt, billed(engine, OTHER_DOMAIN)]);
    } else {
      expect(rejections).toEqual([
        [expect.any(String), expect.objectContaining({ auditRunId: runId, domain: DOMAIN, engine, reason: outcome })],
      ]);
      expect(await auditLedger(runId)).toEqual([lost({ reason: `integrity:${outcome}` }), billed(engine, OTHER_DOMAIN)]);
    }

    // A rejected answer starts no second paid call; only an adapter error does.
    const requests = Array.isArray(reply) ? reply.length : 1;
    const attempts = outcome === "adapter_error" ? 2 : 1;
    expect(harness.calls().filter(({ domain }) => domain === DOMAIN)).toEqual(
      Array(requests * attempts).fill({ via: VIA[engine], domain: DOMAIN }),
    );
    expect(new Set(harness.calls().map(({ via }) => via))).toEqual(new Set([VIA[engine]]));
    expect(harness.fetch).not.toHaveBeenCalled();

    expect(JSON.stringify(Object.values(harness.log).map((fn) => fn.mock.calls))).not.toContain(MARKER);
  });
});

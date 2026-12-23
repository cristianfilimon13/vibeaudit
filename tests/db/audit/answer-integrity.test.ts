import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbClient } from "../setup";
import { auditLedger, seedAuditRun, syntheticReport, type SeededAuditRun } from "../helpers/audit-run";

// A domain is certified only with proof of a complete answer (ADR-47): the real
// `runAudit`, parser and transaction. Only the engine is mocked.

const mocks = vi.hoisted(() => ({
  sendPromptViaCli: vi.fn(),
  cancelSignal: new AbortController().signal,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/logger", () => ({ log: mocks.log }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ get: async () => null, set: async () => "OK" }),
}));
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: vi.fn() }));
vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: (...args: unknown[]) => mocks.sendPromptViaCli(...args),
}));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({ engine: "claude_cli", backend: "claude_cli", source: "database" }),
}));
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
  watchRunCancellation: async () => ({ signal: mocks.cancelSignal, stop: () => undefined }),
  CANCELLATION_POLL_MS: 15_000,
}));

import type { AnswerCompletion, IntegrityReason } from "@/lib/audit/answer-integrity";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { isFailedDomainResult, publicFailureReason } from "@/lib/audit/domain-failure";
import { runAudit } from "@/lib/audit/runner";

interface Answer {
  content: string;
  completion?: AnswerCompletion;
}

// Stands in every answer, so that a log line with text from the answer shows.
const MARKER = "marker-from-the-answer";
const DOMAIN = "SECURITY";
const OTHER_DOMAIN = "ACCESSIBILITY";
const COMPLETE: AnswerCompletion = { state: "complete" };

const H_01 = { ref: "H-01", title: `Weak session timeout ${MARKER}`, file: "src/session.ts" };
const M_01 = { ref: "M-01", title: `Verbose error answer ${MARKER}`, file: "src/errors.ts" };
const L_01 = { ref: "L-01", title: `Unused export ${MARKER}`, file: "src/unused.ts" };
const EXAMPLE_ID = "H-09";
const WITH_EXAMPLE_ID = {
  ...H_01,
  body: ["The runbook needs a title like this one:", "```md", `### ${EXAMPLE_ID}: Example title`, "```"].join("\n"),
};
const WITH_OPEN_BLOCK = { ...M_01, body: "The answer shows the stack:\n```ts\nthrow error;" };

const runs: SeededAuditRun[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cancelSignal = new AbortController().signal;
});

afterEach(async () => {
  for (const run of runs.splice(0)) await run.cleanup();
});

/**
 * Runs one audit in which the engine gives `answer` for the domain under test.
 * The second domain is always complete, so one failure stays below the limit of
 * failed domains.
 */
async function audit(answer: () => Answer): Promise<string> {
  const run = await seedAuditRun([DOMAIN, OTHER_DOMAIN]);
  runs.push(run);
  mocks.sendPromptViaCli.mockImplementation(async (_system: string, user: string) => ({
    ...(user.startsWith(`Domain: ${DOMAIN}\n`)
      ? answer()
      : { content: syntheticReport({ domain: OTHER_DOMAIN }), completion: COMPLETE }),
    model: "claude-sonnet-4-6",
    inputTokens: 100,
    outputTokens: 20,
    tokensUsed: 120,
    durationMs: 1,
  }));
  await runAudit(run.runId);
  return run.runId;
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

function engineCalls(): unknown[] {
  return mocks.sendPromptViaCli.mock.calls.filter(([, user]) => user.startsWith(`Domain: ${DOMAIN}\n`));
}

/** The ledger row of a certified answer. */
const billed = (result: string) => ({ result, metadata: null });
/** The ledger row of a rejected answer. No result carries its cost. */
const rejected = (reason: IntegrityReason) => ({
  result: null,
  metadata: { lostWork: true, reason: `integrity:${reason}`, domain: DOMAIN },
});

function warnings(message: string): unknown[] {
  return mocks.log.warn.mock.calls.filter(([text]) => text === message).map(([, meta]) => meta);
}

function loggedText(): string {
  return JSON.stringify(Object.values(mocks.log).map((fn) => fn.mock.calls));
}

// Each case seeds a run and starts the real `runAudit`. On a loaded machine that
// can pass the 5 s default.
const DB_CASE = { timeout: 30_000 };

describe("answer integrity of a run (real DB)", DB_CASE, () => {
  it.each<[string, Answer, string[]]>([
    [
      "a complete report",
      { content: syntheticReport({ findings: [H_01, M_01] }), completion: COMPLETE },
      ["H-01", "M-01"],
    ],
    [
      "zero findings and a severity table of zeros",
      { content: syntheticReport({ findings: [], coverage: false }), completion: COMPLETE },
      [],
    ],
    [
      "zero findings and the final Coverage heading",
      { content: syntheticReport({ findings: [], declared: null }), completion: COMPLETE },
      [],
    ],
    [
      "no end signal, but the final Coverage heading",
      { content: syntheticReport({ findings: [H_01] }) },
      ["H-01"],
    ],
    [
      "an unknown ID in a code example, with a total that the import accounts for",
      { content: syntheticReport({ findings: [WITH_EXAMPLE_ID] }), completion: COMPLETE },
      ["H-01"],
    ],
  ])("certifies %s", async (_label, answer, refs) => {
    const runId = await audit(() => answer);

    const result = await liveResult(runId);
    expect(result.findings.map(({ findingRef }) => findingRef)).toEqual(refs);
    expect(result.findingsCompleteAt).toEqual(expect.any(Date));
    expect(result.gradeRefined).toEqual(expect.any(String));
    expect(isFailedDomainResult(result)).toBe(false);
    expect(engineCalls()).toHaveLength(1);
    expect(await auditLedger(runId)).toEqual([billed(OTHER_DOMAIN), billed(DOMAIN)]);
    expect(warnings("[AuditRunner] Report total differs from the import")).toEqual([]);
  });

  it("certifies a report with a wrong total and logs the two numbers", async () => {
    const runId = await audit(() => ({
      content: syntheticReport({ findings: [H_01], declared: { HIGH: 3 } }),
      completion: COMPLETE,
    }));

    const result = await liveResult(runId);
    expect(result.findings).toHaveLength(1);
    expect(result.findingsCompleteAt).toEqual(expect.any(Date));
    expect(warnings("[AuditRunner] Report total differs from the import")).toEqual([
      expect.objectContaining({ auditRunId: runId, domain: DOMAIN, declaredTotal: 3, imported: 1 }),
    ]);
    expect(loggedText()).not.toContain(MARKER);
  });

  it.each<[string, Answer, IntegrityReason, string]>([
    [
      "stopped at the turn limit, with valid findings",
      {
        content: syntheticReport({ findings: [H_01, M_01] }),
        completion: { state: "interrupted", reason: "max_turns" },
      },
      "answer_interrupted",
      "The engine stopped before it finished the report. Nothing from this answer was saved.",
    ],
    [
      "stopped at the token limit, with no finding",
      {
        content: `## Summary\n\nThe audit starts with ${MARKER}`,
        completion: { state: "interrupted", reason: "token_limit" },
      },
      "answer_interrupted",
      "The engine stopped before it finished the report. Nothing from this answer was saved.",
    ],
    [
      "has only white space and no end signal",
      { content: " \n\t\n" },
      "answer_interrupted",
      "The engine stopped before it finished the report. Nothing from this answer was saved.",
    ],
    [
      "is a refusal",
      { content: `I cannot help with ${MARKER}.`, completion: { state: "interrupted", reason: "refusal" } },
      "answer_refused",
      "The engine declined to write the report. Nothing from this answer was saved.",
    ],
    [
      "holds only the text between two tool calls",
      { content: `Now I have enough context on ${MARKER}. Let me write the report.`, completion: COMPLETE },
      "no_report",
      "The engine returned no audit report. Nothing from this answer was saved.",
    ],
    [
      "has no end signal and no final Coverage heading",
      { content: syntheticReport({ findings: [H_01], coverage: false }) },
      "end_not_proven",
      "The answer does not show that the report is complete. Nothing from this answer was saved.",
    ],
    [
      "has a code block in the middle that never closes",
      { content: syntheticReport({ findings: [H_01, WITH_OPEN_BLOCK, L_01] }), completion: COMPLETE },
      "findings_lost",
      "The report holds findings that the import could not read. Nothing from this answer was saved.",
    ],
    [
      "has an unknown ID in a code example and a higher total",
      { content: syntheticReport({ findings: [WITH_EXAMPLE_ID], declared: { HIGH: 2 } }), completion: COMPLETE },
      "findings_lost",
      "The report holds findings that the import could not read. Nothing from this answer was saved.",
    ],
    [
      "has an unknown ID in a code example and no severity table",
      { content: syntheticReport({ findings: [WITH_EXAMPLE_ID], declared: null }), completion: COMPLETE },
      "findings_lost",
      "The report holds findings that the import could not read. Nothing from this answer was saved.",
    ],
  ])("fails the domain when the answer %s", async (_label, answer, reason, text) => {
    const runId = await audit(() => answer);

    const result = await liveResult(runId);
    expect(result).toMatchObject({ grade: null, gradeRefined: null, findingsCompleteAt: null });
    expect(isFailedDomainResult(result)).toBe(true);
    expect(publicFailureReason(result)).toBe(text);
    expect(await storedFindings(runId)).toBe(0);

    // A rejected answer never starts a second paid call.
    expect(engineCalls()).toHaveLength(1);
    expect(await auditLedger(runId)).toEqual([rejected(reason), billed(OTHER_DOMAIN)]);

    expect(warnings("[AuditRunner] Domain answer rejected")).toEqual([
      expect.objectContaining({ auditRunId: runId, domain: DOMAIN, engine: "claude_cli", reason }),
    ]);
    expect(loggedText()).not.toContain(MARKER);
  });

  it("logs how many IDs the import could not read, never the IDs", async () => {
    const runId = await audit(() => ({
      content: syntheticReport({ findings: [WITH_EXAMPLE_ID], declared: null }),
      completion: COMPLETE,
    }));

    expect(warnings("[AuditRunner] Domain answer rejected")).toEqual([
      expect.objectContaining({
        auditRunId: runId,
        diagnostic: expect.objectContaining({ imported: 1, unimportedRefs: 1 }),
      }),
    ]);
    expect(loggedText()).not.toContain(EXAMPLE_ID);
  });

  it("keeps the existing failure path when the engine throws", async () => {
    const runId = await audit(() => {
      throw new Error("Claude CLI reported an error: no result after 3 turn(s) (stop_reason: tool_use)");
    });

    const result = await liveResult(runId);
    expect(isFailedDomainResult(result)).toBe(true);
    expect(publicFailureReason(result)).toBe(
      `Domain audit failed. The details are in the server log (run ${runId}).`,
    );
    expect(engineCalls()).toHaveLength(2);
    expect(await auditLedger(runId)).toEqual([billed(OTHER_DOMAIN)]);
  });

  it.each<[string, () => Answer, ReturnType<typeof rejected>[]]>([
    [
      "the engine stops with a cancel error",
      () => {
        throw new AuditCanceledError("Claude CLI call canceled");
      },
      [],
    ],
    [
      "the cut answer still arrives",
      () => ({
        content: syntheticReport({ findings: [H_01] }),
        completion: { state: "interrupted", reason: "not_final" },
      }),
      [rejected("answer_interrupted")],
    ],
  ])("writes no failure row when the user cancels during the call and %s", async (_label, answer, ledger) => {
    const controller = new AbortController();
    mocks.cancelSignal = controller.signal;

    const runId = await audit(() => {
      controller.abort();
      return answer();
    });

    expect(await dbClient.auditResult.count({ where: { auditRunId: runId } })).toBe(0);
    expect(mocks.sendPromptViaCli).toHaveBeenCalledTimes(1);
    expect(await auditLedger(runId)).toEqual(ledger);
  });
});

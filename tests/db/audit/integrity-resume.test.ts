import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditDomain } from "@/generated/prisma";
import { dbClient } from "../setup";
import { auditLedger, seedAuditRun, syntheticReport, type SeededAuditRun } from "../helpers/audit-run";

// A run that continues after a rejected answer (ADR-44 and ADR-47 together). The
// first pass certifies one domain, rejects the answer of the second, and stops
// before the third is done, as when a worker loses its lock. The second pass
// audits only the two domains that have no valid result. The real `runAudit` and
// the real database; only the engine is mocked.

const mocks = vi.hoisted(() => ({ sendPromptViaCli: vi.fn() }));

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));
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

import type { AnswerCompletion } from "@/lib/audit/answer-integrity";
import { isFailedDomainResult, publicFailureReason } from "@/lib/audit/domain-failure";
import { newestResultPerDomain, isEvaluatedResult } from "@/lib/audit/run-coverage";
import { runAudit } from "@/lib/audit/runner";

// The CLI engines audit one domain at a time, in this order.
const CERTIFIED = "SECURITY";
const REJECTED = "ACCESSIBILITY";
const NOT_REACHED = "PERFORMANCE";
const DOMAINS = [CERTIFIED, REJECTED, NOT_REACHED] as const;

const INTERRUPTED_TEXT = "The engine stopped before it finished the report. Nothing from this answer was saved.";
const LOST_FINDINGS_TEXT =
  "The report holds findings that the import could not read. Nothing from this answer was saved.";

type EngineAnswer = (domain: AuditDomain) => { content: string; completion: AnswerCompletion };

const complete: EngineAnswer = (domain) => ({
  content: syntheticReport({ domain }),
  completion: { state: "complete" },
});
/** A full report. Only the signal of the engine says that it is cut. */
const cutAtTurnLimit: EngineAnswer = (domain) => ({
  content: syntheticReport({ domain }),
  completion: { state: "interrupted", reason: "max_turns" },
});
const withOpenCodeBlock: EngineAnswer = (domain) => ({
  content: syntheticReport({
    domain,
    findings: [
      { ref: "H-01", title: "Missing label", file: "src/api.ts", body: "The code:\n```ts\nrender();" },
      { ref: "M-01", title: "Missing hint", file: "src/api.ts" },
    ],
  }),
  completion: { state: "complete" },
});

let run: SeededAuditRun;

beforeEach(async () => {
  mocks.sendPromptViaCli.mockReset();
  run = await seedAuditRun(DOMAINS);
});

afterEach(async () => {
  await run.cleanup();
});

/** Runs one pass and returns the domains that the engine was asked for, in order. */
async function pass(answers: Partial<Record<AuditDomain, EngineAnswer>>, continueRun: boolean): Promise<AuditDomain[]> {
  const asked: AuditDomain[] = [];
  const worker = new AbortController();
  mocks.sendPromptViaCli.mockImplementation(async (_system: string, user: string) => {
    const domain = DOMAINS.find((candidate) => user.startsWith(`Domain: ${candidate}\n`));
    if (!domain) throw new Error("The engine got a prompt that this run does not expect");
    asked.push(domain);
    const answer = answers[domain];
    if (!answer) {
      // The worker loses its lock during this call. The call gives no answer.
      worker.abort(new Error("The worker lost its lock"));
      throw worker.signal.reason;
    }
    return {
      ...answer(domain),
      model: "claude-sonnet-4-6",
      inputTokens: 100,
      outputTokens: 20,
      tokensUsed: 120,
      durationMs: 1,
    };
  });
  await runAudit(run.runId, { continueRun, signal: worker.signal });
  return asked;
}

function firstPass(): Promise<AuditDomain[]> {
  return pass({ [CERTIFIED]: complete, [REJECTED]: cutAtTurnLimit }, false);
}

/** Every result of a domain, the deleted ones too, from the oldest. */
function resultsOf(domain: AuditDomain) {
  return dbClient.auditResult.findMany({
    where: { auditRunId: run.runId, auditPrompt: { domain } },
    include: {
      auditPrompt: { select: { domain: true } },
      findings: { orderBy: { id: "asc" } },
    },
    orderBy: { createdAt: "asc" },
  });
}

function storedRun() {
  return dbClient.auditRun.findUniqueOrThrow({ where: { id: run.runId } });
}

const billed = (domain: AuditDomain) => ({ result: domain, metadata: null });
const rejected = (reason: string) => ({
  result: null,
  metadata: { lostWork: true, reason: `integrity:${reason}`, domain: REJECTED },
});

// Each case seeds a run and starts the real `runAudit` twice. On a loaded machine
// that can pass the 5 s default.
const DB_CASE = { timeout: 30_000 };

describe("a run that continues after a rejected answer (real DB)", DB_CASE, () => {
  it("stops with the failure on record and the run still open", async () => {
    expect(await firstPass()).toEqual(DOMAINS);

    expect((await storedRun()).status).toBe("RUNNING");
    const [failure, ...others] = await resultsOf(REJECTED);
    expect(others).toEqual([]);
    expect(publicFailureReason(failure)).toBe(INTERRUPTED_TEXT);
    expect(await resultsOf(NOT_REACHED)).toEqual([]);
    expect(await auditLedger(run.runId)).toEqual([rejected("answer_interrupted"), billed(CERTIFIED)]);
  });

  it("audits only the domains with no valid result, and certifies them", async () => {
    await firstPass();
    const certified = await resultsOf(CERTIFIED);
    const [failure] = await resultsOf(REJECTED);

    const asked = await pass({ [REJECTED]: complete, [NOT_REACHED]: complete }, true);

    expect(asked).toEqual([REJECTED, NOT_REACHED]);
    // The valid result is the same row, with the same findings.
    expect(await resultsOf(CERTIFIED)).toEqual(certified);

    const [retired, replacement, ...others] = await resultsOf(REJECTED);
    expect(others).toEqual([]);
    expect(retired).toMatchObject({ id: failure.id, deletedAt: expect.any(Date) });
    expect(replacement).toMatchObject({
      deletedAt: null,
      findingsCompleteAt: expect.any(Date),
      gradeRefined: expect.any(String),
      findings: [{ findingRef: "H-01", deletedAt: null }],
    });
    expect(isFailedDomainResult(replacement)).toBe(false);

    // The whole plan has a valid result, so the run has a grade and no partial note.
    expect(await storedRun()).toMatchObject({
      status: "PARSING",
      overallGradeRefined: expect.any(String),
      errorMessage: null,
    });
    // The rejected call keeps its own row. Each other call bills its result.
    expect(await auditLedger(run.runId)).toEqual([
      rejected("answer_interrupted"),
      billed(REJECTED),
      billed(NOT_REACHED),
      billed(CERTIFIED),
    ]);
  });

  it("keeps one failure when the second answer is rejected too", async () => {
    await firstPass();
    const certified = await resultsOf(CERTIFIED);

    const asked = await pass({ [REJECTED]: withOpenCodeBlock, [NOT_REACHED]: complete }, true);

    // No second paid call for the rejected answer in the same pass.
    expect(asked).toEqual([REJECTED, NOT_REACHED]);
    expect(await resultsOf(CERTIFIED)).toEqual(certified);

    const failures = await resultsOf(REJECTED);
    const live = failures.filter(({ deletedAt }) => deletedAt === null);
    expect(failures).toHaveLength(2);
    expect(live).toHaveLength(1);
    // The page shows the reason of the last answer.
    expect(publicFailureReason(live[0])).toBe(LOST_FINDINGS_TEXT);
    expect(failures.flatMap(({ findings }) => findings)).toEqual([]);

    expect(await storedRun()).toMatchObject({
      status: "PARSING",
      overallGradeRefined: null,
      errorMessage: expect.stringContaining("2/3 domains completed successfully"),
    });
    expect(await auditLedger(run.runId)).toEqual([
      rejected("answer_interrupted"),
      rejected("findings_lost"),
      billed(NOT_REACHED),
      billed(CERTIFIED),
    ]);
  });
});

// A prompt can change version between two audits of a domain. The run then holds
// two live results of the domain, and the newest one decides. Here the newest one
// failed and an older one is a finished audit.
describe("a failed domain with an older finished audit (real DB)", DB_CASE, () => {
  const extraPrompts: string[] = [];

  afterEach(async () => {
    // The results reference the prompts, so the run goes first.
    await run.cleanup();
    await dbClient.auditPrompt.deleteMany({ where: { id: { in: extraPrompts.splice(0) } } });
  });

  /** `finished` names the prompt of the finished audit. The failed one has the other prompt. */
  async function seedNewerFailure(finished: "active prompt" | "old prompt") {
    await pass({ [CERTIFIED]: complete, [REJECTED]: complete }, false);
    const [older] = await resultsOf(REJECTED);
    const prompt = await dbClient.auditPrompt.findUniqueOrThrow({
      where: { id: older.auditPromptId },
      select: { domain: true, name: true, content: true, version: true },
    });
    const oldPrompt = await dbClient.auditPrompt.create({
      data: { ...prompt, version: prompt.version - 1, active: false },
    });
    extraPrompts.push(oldPrompt.id);
    if (finished === "old prompt") {
      await dbClient.auditResult.update({ where: { id: older.id }, data: { auditPromptId: oldPrompt.id } });
    }
    const text = `# ${REJECTED} Audit Failed\n\nError: ${LOST_FINDINGS_TEXT}`;
    const failure = await dbClient.auditResult.create({
      data: {
        auditRunId: run.runId,
        auditPromptId: finished === "active prompt" ? oldPrompt.id : older.auditPromptId,
        promptVersion: prompt.version,
        markdownRaw: text,
        markdownRefined: text,
        createdAt: new Date(older.createdAt.getTime() + 60_000),
      },
    });
    return { older: (await resultsOf(REJECTED))[0], failureId: failure.id };
  }

  async function liveResults() {
    return (await resultsOf(REJECTED)).filter(({ deletedAt }) => deletedAt === null);
  }

  /** The answer of the page: does the domain count as audited? */
  async function domainIsAudited() {
    const [current] = newestResultPerDomain(await liveResults());
    return isEvaluatedResult(current);
  }

  it("replaces both results when the finished one has the active prompt", async () => {
    const { older, failureId } = await seedNewerFailure("active prompt");
    const ledger = await auditLedger(run.runId);

    await pass({ [REJECTED]: complete, [NOT_REACHED]: complete }, true);

    const results = await resultsOf(REJECTED);
    const retired = results.filter(({ deletedAt }) => deletedAt !== null);
    expect(retired.map(({ id }) => id).sort()).toEqual([older.id, failureId].sort());
    expect(retired.flatMap(({ findings }) => findings).every(({ deletedAt }) => deletedAt !== null)).toBe(true);
    const live = await liveResults();
    expect(live).toHaveLength(1);
    expect(live[0].findings).toMatchObject([{ findingRef: "H-01", deletedAt: null }]);
    expect(await domainIsAudited()).toBe(true);
    // The answer was stored: no call is on the ledger as lost.
    expect(await auditLedger(run.runId)).toHaveLength(ledger.length + 2);
    expect(await auditLedger(run.runId)).toEqual(
      expect.arrayContaining([billed(REJECTED), billed(NOT_REACHED), billed(CERTIFIED)]),
    );
    expect(await storedRun()).toMatchObject({ overallGradeRefined: expect.any(String), errorMessage: null });
  });

  it("keeps the finished audit when the retry with its prompt fails", async () => {
    const { older, failureId } = await seedNewerFailure("active prompt");

    await pass({ [REJECTED]: cutAtTurnLimit, [NOT_REACHED]: complete }, true);

    const live = await liveResults();
    expect(live.map(({ id }) => id).sort()).toEqual([older.id, failureId].sort());
    // The report, the grade and the findings are the same rows.
    expect(live.find(({ id }) => id === older.id)).toEqual(older);
    // The domain still reads as failed, with the reason of the last answer.
    expect(await domainIsAudited()).toBe(false);
    expect(publicFailureReason(live.find(({ id }) => id === failureId)!)).toBe(INTERRUPTED_TEXT);
    expect(await storedRun()).toMatchObject({
      overallGradeRefined: null,
      errorMessage: expect.stringContaining("2/3 domains completed successfully"),
    });
  });

  it.each(["active prompt", "old prompt"] as const)(
    "audits the domain again after the worker stops during the retry (finished audit: %s)",
    async (finished) => {
      const { older } = await seedNewerFailure(finished);

      // The worker stops during the retry: nothing replaced the failed result.
      expect(await pass({}, true)).toEqual([REJECTED]);
      expect(await domainIsAudited()).toBe(false);

      expect(await pass({ [REJECTED]: complete, [NOT_REACHED]: complete }, true)).toEqual([REJECTED, NOT_REACHED]);
      expect(await domainIsAudited()).toBe(true);
      const live = await liveResults();
      // An older result under another prompt stays. The newest one stands for the domain.
      expect(live.map(({ id }) => id).includes(older.id)).toBe(finished === "old prompt");
      expect(live).toHaveLength(finished === "old prompt" ? 2 : 1);
    },
  );
});

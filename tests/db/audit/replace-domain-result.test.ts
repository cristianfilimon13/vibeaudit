import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma";
import { dbClient } from "../setup";
import { seedAuditRun, syntheticReport, type SeededAuditRun } from "../helpers/audit-run";

// Bug: single-domain re-audit empties the domain while it runs. The re-audit now
// retires the domain's old result in the transaction that writes the new one.
// These tests run on the real test DB, in autocommit mode (not withTx): the swap
// opens its own transaction, and the live-only unique index on
// (auditRunId, auditPromptId) is what makes the order matter.

const dbState = vi.hoisted(() => ({ client: null as unknown }));
const mocks = vi.hoisted(() => ({
  sendPromptViaCli: vi.fn(),
  sendQualityPrompt: vi.fn(),
  runStaticAnalyzers: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) throw new Error("Real-DB test client is not set");
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// What the real `runSingleDomain` reaches outside the database.
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ get: async () => null, set: async () => "OK" }),
}));
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: mocks.sendQualityPrompt }));
vi.mock("@/lib/audit/claude-cli-client", () => ({ sendPromptViaCli: mocks.sendPromptViaCli }));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({ engine: "claude_cli", backend: "claude_cli", source: "database" }),
}));
vi.mock("@/lib/audit/graph/fresh", () => ({ ensureGraphFresh: async () => ({ status: "no-graph" }) }));
// Only the scan is fake: the static findings go through the real writer.
vi.mock("@/lib/audit/static-analyzers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/static-analyzers")>()),
  runStaticAnalyzers: mocks.runStaticAnalyzers,
}));
// The seed already wrote the working copy, so the refresh has nothing to do.
vi.mock("@/lib/repo/fs-working-copy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo/fs-working-copy")>()),
  materializeFsWorkingCopy: async () => undefined,
}));

import type { AnswerCompletion, IntegrityReason } from "@/lib/audit/answer-integrity";
import { replaceDomainResult, runSingleDomain } from "@/lib/audit/runner";
import { persistStaticFindingsForResult, prepareStaticFindingRows } from "@/lib/audit/static-analyzers/persistence";
import type { StaticAnalyzerFinding, StaticAnalyzerReport } from "@/lib/audit/static-analyzers/types";

type Seeded = {
  userId: string;
  promptId: string;
  runId: string;
  oldResultId: string;
  oldFindingId: string;
};

const seeded: Seeded[] = [];
const triggers: { trigger: string; fn: string; table: "audit_results" | "findings" }[] = [];
const originalFindingsCompleteAt = new Date("2026-11-01T00:00:00.000Z");

beforeAll(() => {
  dbState.client = dbClient;
});

afterEach(async () => {
  for (const { trigger, fn, table } of triggers.splice(0)) {
    await dbClient.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
    await dbClient.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
  }
  for (const row of seeded.splice(0)) {
    // Cascades project → run → result → findings.
    await dbClient.user.deleteMany({ where: { id: row.userId } });
    await dbClient.auditPrompt.deleteMany({ where: { id: row.promptId } });
  }
});

async function seedCompletedDomain(): Promise<Seeded> {
  const suffix = crypto.randomUUID();
  const user = await dbClient.user.create({ data: { email: `reaudit-${suffix}@example.com` } });
  const project = await dbClient.project.create({
    data: {
      userId: user.id,
      name: `Reaudit ${suffix}`,
      slug: `reaudit-${suffix}`,
      repoPath: "/tmp/vibeaudit-reaudit",
    },
  });
  const prompt = await dbClient.auditPrompt.create({
    data: {
      domain: "ACCESSIBILITY",
      version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
      name: "Accessibility",
      content: "Audit accessibility",
    },
  });
  const run = await dbClient.auditRun.create({
    data: {
      projectId: project.id,
      slug: `reaudit-${suffix}`,
      status: "COMPLETED",
      completedAt: new Date("2026-11-01T00:00:00.000Z"),
    },
  });
  const oldResult = await dbClient.auditResult.create({
    data: {
      auditRunId: run.id,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      markdownRaw: "## Grade: C",
      findingsCompleteAt: originalFindingsCompleteAt,
    },
  });
  const oldFinding = await dbClient.finding.create({
    data: {
      auditResultId: oldResult.id,
      severity: "HIGH",
      category: "Accessibility",
      title: "Finding from the first audit",
      description: "Persisted before the re-audit",
      fingerprint: `old-${suffix}`,
    },
  });
  const row = {
    userId: user.id,
    promptId: prompt.id,
    runId: run.id,
    oldResultId: oldResult.id,
    oldFindingId: oldFinding.id,
  };
  seeded.push(row);
  return row;
}

const staticFinding: StaticAnalyzerFinding = {
  domain: "ACCESSIBILITY",
  severity: "LOW",
  category: "Accessibility",
  title: "Static finding from the re-audit",
  description: "The analyzer found an accessibility issue",
  analyzerId: "test-analyzer",
  analyzerVersion: "1",
  ruleId: "test-rule",
  confidence: "high",
  evidence: [],
  fingerprint: "new-static",
};

function newResultData(row: Seeded, markdownRaw: string) {
  return {
    auditRunId: row.runId,
    auditPromptId: row.promptId,
    promptVersion: 1,
    markdownRaw,
  };
}

const staticRows = prepareStaticFindingRows([staticFinding]);

async function writeFindings(tx: Prisma.TransactionClient, auditResultId: string) {
  await tx.finding.createMany({
    data: {
      auditResultId,
      severity: "HIGH",
      category: "Accessibility",
      title: "LLM finding from the re-audit",
      description: "The auditor found an accessibility issue",
      fingerprint: "new-llm",
    },
  });
  await persistStaticFindingsForResult(auditResultId, staticRows, tx);
}

// Makes the INSERT of the new result fail inside Postgres, the way a dropped
// connection or a rejected row would fail the swap.
async function failResultInsertsWith(markdownRaw: string): Promise<void> {
  const id = crypto.randomUUID().replace(/-/g, "");
  const fn = `reaudit_test_fail_${id}`;
  const trigger = `reaudit_test_fail_trg_${id}`;
  triggers.push({ trigger, fn, table: "audit_results" });
  await dbClient.$executeRawUnsafe(
    `CREATE FUNCTION ${fn}() RETURNS trigger AS $$
     BEGIN
       RAISE EXCEPTION 'simulated result insert failure';
     END;
     $$ LANGUAGE plpgsql`,
  );
  await dbClient.$executeRawUnsafe(
    `CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_results
     FOR EACH ROW WHEN (NEW."markdownRaw" = '${markdownRaw.replace(/'/g, "''")}')
     EXECUTE FUNCTION ${fn}()`,
  );
}

describe("replaceDomainResult (real DB)", () => {
  it("commits and certifies the new result with both sources while retiring the old result and findings", async () => {
    const row = await seedCompletedDomain();

    const created = await replaceDomainResult(
      row.runId,
      row.promptId,
      newResultData(row, "## Grade: A"),
      writeFindings,
    );

    const live = await dbClient.auditResult.findMany({
      where: { auditRunId: row.runId, auditPromptId: row.promptId, deletedAt: null },
      select: { id: true, findingsCompleteAt: true },
    });
    expect(live).toEqual([{ id: created.id, findingsCompleteAt: expect.any(Date) }]);
    expect(created.findingsCompleteAt).toEqual(live[0].findingsCompleteAt);
    const newFindings = await dbClient.finding.findMany({
      where: { auditResultId: created.id, deletedAt: null },
      select: { source: true, fingerprint: true },
      orderBy: { fingerprint: "asc" },
    });
    expect(newFindings).toEqual([
      { source: "LLM", fingerprint: "new-llm" },
      { source: "STATIC_ANALYZER", fingerprint: "new-static" },
    ]);
    const oldResult = await dbClient.auditResult.findUniqueOrThrow({ where: { id: row.oldResultId } });
    const oldFinding = await dbClient.finding.findUniqueOrThrow({ where: { id: row.oldFindingId } });
    expect(oldResult.deletedAt).not.toBeNull();
    expect(oldResult.findingsCompleteAt).toEqual(originalFindingsCompleteAt);
    expect(oldFinding.deletedAt).toEqual(oldResult.deletedAt);
  });

  it("retires a finding that the recovery script adds to the old result at the same time", async () => {
    const row = await seedCompletedDomain();

    const { recoveredId, replacement } = await dbClient.$transaction(async (tx) => {
      // As in scripts/reparse-llm-findings.ts: lock the result, then write to it.
      await tx.$queryRaw`SELECT id FROM audit_results WHERE id = ${row.oldResultId} FOR UPDATE`;
      const { id } = await tx.finding.create({
        data: {
          auditResultId: row.oldResultId,
          severity: "HIGH",
          category: "Accessibility",
          title: "Recovered finding",
          description: "Added by the script",
          fingerprint: "recovered",
        },
      });
      const pending = replaceDomainResult(row.runId, row.promptId, newResultData(row, "## Grade: A"), writeFindings);
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await expect.poll(async () => {
        // Not through `tx`: a transaction reads one snapshot of the activity view.
        const [{ blocked }] = await dbClient.$queryRaw<{ blocked: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
          ) AS blocked
        `;
        return blocked;
      }, { timeout: 10_000 }).toBe(true);
      return { recoveredId: id, replacement: { pending } };
    }, { timeout: 15_000 });
    await replacement.pending;

    const live = await dbClient.finding.findMany({
      where: { deletedAt: null, auditResult: { auditRunId: row.runId } },
      select: { fingerprint: true },
      orderBy: { fingerprint: "asc" },
    });
    expect(live).toEqual([{ fingerprint: "new-llm" }, { fingerprint: "new-static" }]);
    const recovered = await dbClient.finding.findUniqueOrThrow({ where: { id: recoveredId } });
    expect(recovered.deletedAt).not.toBeNull();
  });

  it("rolls back the entire replacement when the finding writer fails", async () => {
    const row = await seedCompletedDomain();
    const markdownRaw = "## Grade: B";

    await expect(
      replaceDomainResult(row.runId, row.promptId, newResultData(row, markdownRaw), async (tx, id) => {
        await writeFindings(tx, id);
        throw new Error("simulated finding writer failure");
      }),
    ).rejects.toThrow("simulated finding writer failure");

    const oldResult = await dbClient.auditResult.findUniqueOrThrow({ where: { id: row.oldResultId } });
    const oldFinding = await dbClient.finding.findUniqueOrThrow({ where: { id: row.oldFindingId } });
    expect(oldResult.deletedAt).toBeNull();
    expect(oldFinding.deletedAt).toBeNull();
    expect(await dbClient.auditResult.count({ where: { auditRunId: row.runId } })).toBe(1);
  });

  it("keeps the old result and its findings live when the new result cannot be written", async () => {
    const row = await seedCompletedDomain();
    const markdownRaw = `## Grade: A ${crypto.randomUUID()}`;
    await failResultInsertsWith(markdownRaw);

    await expect(
      replaceDomainResult(row.runId, row.promptId, newResultData(row, markdownRaw), writeFindings),
    ).rejects.toThrow(/simulated result insert failure/);

    const oldResult = await dbClient.auditResult.findUniqueOrThrow({ where: { id: row.oldResultId } });
    const oldFinding = await dbClient.finding.findUniqueOrThrow({ where: { id: row.oldFindingId } });
    expect(oldResult.deletedAt).toBeNull();
    expect(oldFinding.deletedAt).toBeNull();
  });

  it("keeps the analyzer's finding count accurate across parallel writes", async () => {
    const row = await seedCompletedDomain();
    const analyzerRun = await dbClient.staticAnalyzerRun.create({
      data: {
        auditRunId: row.runId,
        analyzerId: staticFinding.analyzerId,
        analyzerVersion: staticFinding.analyzerVersion,
        status: "COMPLETED",
      },
    });
    const report: StaticAnalyzerReport = {
      findings: [],
      diagnostics: [],
      results: [{
        analyzerRunId: analyzerRun.id,
        analyzerId: analyzerRun.analyzerId,
        analyzerVersion: analyzerRun.analyzerVersion,
        findings: [],
        diagnostics: [],
      }],
    };
    const firstWritten = Promise.withResolvers<void>();
    const secondPid = Promise.withResolvers<number>();
    const firstRows = prepareStaticFindingRows([staticFinding], report);
    const secondRows = prepareStaticFindingRows([{ ...staticFinding, fingerprint: "parallel-static" }], report);

    await Promise.all([
      dbClient.$transaction(async (tx) => {
        await persistStaticFindingsForResult(row.oldResultId, firstRows, tx);
        firstWritten.resolve();
        const writerPid = await secondPid.promise;

        // Keep the first count uncommitted until the second writer is waiting
        // on it. The second count must include the first writer after it commits.
        await expect.poll(async () => {
          const [result] = await tx.$queryRaw<{ blocked: boolean }[]>`
            SELECT pg_backend_pid() = ANY(pg_blocking_pids(${writerPid}::int)) AS blocked
          `;
          return result.blocked;
        }).toBe(true);
      }),
      dbClient.$transaction(async (tx) => {
        await firstWritten.promise;
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        secondPid.resolve(pid);
        await persistStaticFindingsForResult(row.oldResultId, secondRows, tx);
      }),
    ]);

    const stored = await dbClient.staticAnalyzerRun.findUniqueOrThrow({ where: { id: analyzerRun.id } });
    expect(stored.findingsCreated).toBe(2);
  });

  // A failed domain's placeholder writes its static findings with no
  // transaction of its own, while a sibling domain's replace is still open.
  it("keeps the analyzer's finding count accurate when a writer has no transaction", async () => {
    const row = await seedCompletedDomain();
    const analyzerRun = await dbClient.staticAnalyzerRun.create({
      data: {
        auditRunId: row.runId,
        analyzerId: staticFinding.analyzerId,
        analyzerVersion: staticFinding.analyzerVersion,
        status: "COMPLETED",
      },
    });
    const report: StaticAnalyzerReport = {
      findings: [],
      diagnostics: [],
      results: [{
        analyzerRunId: analyzerRun.id,
        analyzerId: analyzerRun.analyzerId,
        analyzerVersion: analyzerRun.analyzerVersion,
        findings: [],
        diagnostics: [],
      }],
    };
    const firstWritten = Promise.withResolvers<void>();
    const firstRows = prepareStaticFindingRows([staticFinding], report);
    const placeholderRows = prepareStaticFindingRows([{ ...staticFinding, fingerprint: "placeholder-static" }], report);

    await Promise.all([
      dbClient.$transaction(async (tx) => {
        await persistStaticFindingsForResult(row.oldResultId, firstRows, tx);
        firstWritten.resolve();

        // Keep the first count uncommitted until the other writer waits on it.
        await expect.poll(async () => {
          const [result] = await tx.$queryRaw<{ blocked: boolean }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
            ) AS blocked
          `;
          return result.blocked;
        }).toBe(true);
      }),
      firstWritten.promise.then(() =>
        persistStaticFindingsForResult(row.oldResultId, placeholderRows),
      ),
    ]);

    const stored = await dbClient.staticAnalyzerRun.findUniqueOrThrow({ where: { id: analyzerRun.id } });
    expect(stored.findingsCreated).toBe(2);
  });
});

const DOMAIN = "ACCESSIBILITY";
const COMPLETE: AnswerCompletion = { state: "complete" };

// Each title shares a word with line 1 of the seeded file, so the evidence rules
// keep the finding in the report.
const H_01 = { ref: "H-01", title: "Export dialog traps the focus", file: "src/api.ts", line: 1 };
const M_01 = { ref: "M-01", title: "Export heading skips a level", file: "src/api.ts", line: 1 };
const L_01 = { ref: "L-01", title: "Export input hides its hint", file: "src/api.ts", line: 1 };

interface Answer {
  content: string;
  completion: AnswerCompletion;
}

const VALID: Answer = {
  content: syntheticReport({ domain: DOMAIN, findings: [M_01, L_01] }),
  completion: COMPLETE,
};
// The text is a complete report: only the signal of the engine says that it is cut.
const STOPPED_AT_TURN_LIMIT: Answer = {
  content: VALID.content,
  completion: { state: "interrupted", reason: "max_turns" },
};
const WITH_OPEN_BLOCK: Answer = {
  content: syntheticReport({
    domain: DOMAIN,
    findings: [{ ...M_01, body: "The heading is here:\n```tsx\n<h4 />" }, L_01],
  }),
  completion: COMPLETE,
};

const ENGINE_USAGE = {
  model: "claude-sonnet-4-6",
  inputTokens: 100,
  outputTokens: 20,
  tokensUsed: 120,
  durationMs: 1,
};

const runs: SeededAuditRun[] = [];

/** A completed report with one graded domain: two LLM findings, one of them triaged, and a static one. */
async function seedAuditedDomain(): Promise<SeededAuditRun & { resultId: string }> {
  const run = await seedAuditRun([DOMAIN], { status: "COMPLETED" });
  runs.push(run);
  await dbClient.auditRun.update({
    where: { id: run.runId },
    data: {
      completedAt: originalFindingsCompleteAt,
      keySource: "managed",
      phasePlan: [[DOMAIN]],
      overallGradeRefined: "D",
      overallCleanupEffort: "S",
      gradingModel: "ceiling_v1",
    },
  });
  const { id: resultId } = await dbClient.auditResult.create({
    data: {
      auditRunId: run.runId,
      auditPromptId: run.promptIds[0],
      promptVersion: 1,
      markdownRaw: "# The first report",
      gradeRefined: "D",
      cleanupEffort: "S",
      refinedSeverityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 1, INFO: 0 },
      findingsCompleteAt: originalFindingsCompleteAt,
    },
  });
  const llmFinding = {
    auditResultId: resultId,
    category: "Accessibility",
    description: "Persisted before the re-audit",
    filePath: "src/api.ts",
  };
  await dbClient.finding.createMany({
    data: [
      { ...llmFinding, severity: "HIGH", findingRef: "H-01", title: H_01.title, fingerprint: "old-h-01" },
      {
        ...llmFinding,
        severity: "MEDIUM",
        status: "FALSE_POSITIVE",
        findingRef: "M-01",
        title: M_01.title,
        fingerprint: "old-m-01",
      },
    ],
  });
  await persistStaticFindingsForResult(resultId, staticRows);
  return { ...run, resultId };
}

/** The re-audit of the worker, with an engine that gives `answer`. */
function reaudit(run: SeededAuditRun, answer: Answer): Promise<void> {
  mocks.sendPromptViaCli.mockResolvedValueOnce({ ...ENGINE_USAGE, ...answer });
  return runSingleDomain(run.projectId, DOMAIN, { auditRunId: run.runId, engine: "claude_cli" });
}

/**
 * Every row of the report, with all its columns. The deleted rows are here too,
 * so a retired result or an extra row shows. The heartbeat of a re-audit moves
 * the two clocks of the run, so they stay out.
 */
function storedReport(auditRunId: string) {
  return dbClient.auditRun.findUniqueOrThrow({
    where: { id: auditRunId },
    omit: { updatedAt: true, lastProgressAt: true },
    include: {
      results: { include: { findings: { orderBy: { id: "asc" } } }, orderBy: { id: "asc" } },
      refinementRun: true,
      domainMatches: true,
    },
  });
}

/** The ledger rows of the paid calls, in the order of the calls. */
function paidCalls(auditRunId: string) {
  return dbClient.apiUsage.findMany({
    where: { auditRunId },
    orderBy: { createdAt: "asc" },
    select: { kind: true, auditResultId: true, metadata: true },
  });
}

function lostCall(reason: string) {
  return { kind: "AUDIT", auditResultId: null, metadata: { lostWork: true, reason, domain: DOMAIN } };
}

// Makes Postgres drop one row of the INSERT without an error, so that only the
// row count shows that a finding is missing.
async function skipFindingInsertsWith(title: string): Promise<void> {
  const id = crypto.randomUUID().replace(/-/g, "");
  const fn = `reaudit_test_skip_${id}`;
  const trigger = `reaudit_test_skip_trg_${id}`;
  triggers.push({ trigger, fn, table: "findings" });
  await dbClient.$executeRawUnsafe(
    `CREATE FUNCTION ${fn}() RETURNS trigger AS $$
     BEGIN
       RETURN NULL;
     END;
     $$ LANGUAGE plpgsql`,
  );
  await dbClient.$executeRawUnsafe(
    `CREATE TRIGGER ${trigger} BEFORE INSERT ON findings
     FOR EACH ROW WHEN (NEW.title = '${title}')
     EXECUTE FUNCTION ${fn}()`,
  );
}

// Each case seeds a report and starts the real `runSingleDomain`. On a loaded
// machine that can pass the 5 s default.
const DB_CASE = { timeout: 30_000 };

describe("re-audit of one domain with a rejected answer (real DB)", DB_CASE, () => {
  beforeEach(() => {
    mocks.sendPromptViaCli.mockReset();
    // The match with the old findings pairs nothing. No finding needs the reviewer.
    mocks.sendQualityPrompt.mockReset().mockResolvedValue({
      response: { ...ENGINE_USAGE, content: '{"pairs":[]}' },
      viaCli: true,
    });
    mocks.runStaticAnalyzers.mockReset().mockResolvedValue({
      findings: [staticFinding],
      diagnostics: [],
      results: [],
    });
    vi.stubGlobal("fetch", () => {
      throw new Error("A test must not use the network");
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const run of runs.splice(0)) await run.cleanup();
  });

  it.each<[string, Answer, IntegrityReason]>([
    ["stops at the turn limit", STOPPED_AT_TURN_LIMIT, "answer_interrupted"],
    ["has a code block that never closes", WITH_OPEN_BLOCK, "findings_lost"],
  ])("leaves the old result as it was when the answer %s", async (_label, answer, reason) => {
    const run = await seedAuditedDomain();
    const before = await storedReport(run.runId);

    await expect(reaudit(run, answer)).rejects.toMatchObject({ name: "AnswerIntegrityError", reason });

    expect(await storedReport(run.runId)).toEqual(before);
    expect(await paidCalls(run.runId)).toEqual([lostCall(`integrity:${reason}`)]);
    expect(mocks.sendPromptViaCli).toHaveBeenCalledTimes(1);
  });

  it("duplicates nothing when two answers in a row are rejected", async () => {
    const run = await seedAuditedDomain();
    const before = await storedReport(run.runId);

    await expect(reaudit(run, STOPPED_AT_TURN_LIMIT)).rejects.toMatchObject({ reason: "answer_interrupted" });
    await expect(reaudit(run, WITH_OPEN_BLOCK)).rejects.toMatchObject({ reason: "findings_lost" });

    expect(await storedReport(run.runId)).toEqual(before);
    expect(await paidCalls(run.runId)).toEqual([
      lostCall("integrity:answer_interrupted"),
      lostCall("integrity:findings_lost"),
    ]);
    expect(mocks.sendPromptViaCli).toHaveBeenCalledTimes(2);
  });

  it("replaces the old result once when a valid answer follows a rejected one", async () => {
    const run = await seedAuditedDomain();

    await expect(reaudit(run, STOPPED_AT_TURN_LIMIT)).rejects.toMatchObject({ reason: "answer_interrupted" });
    await reaudit(run, VALID);

    const { results } = await storedReport(run.runId);
    const live = results.filter(({ deletedAt }) => deletedAt === null);
    expect(live).toEqual([
      expect.objectContaining({ gradeRefined: "C", findingsCompleteAt: expect.any(Date) }),
    ]);
    expect(live[0].id).not.toBe(run.resultId);
    // Over the whole run: a finding that stays live on the old result shows.
    const liveFindings = await dbClient.finding.findMany({
      where: { deletedAt: null, auditResult: { auditRunId: run.runId } },
      select: { auditResultId: true, title: true },
      orderBy: { title: "asc" },
    });
    expect(liveFindings).toEqual(
      [M_01, L_01, staticFinding].map(({ title }) => ({ auditResultId: live[0].id, title })),
    );

    // The rejected answer left no result of its own in the history.
    expect(results).toHaveLength(2);
    const audits = (await paidCalls(run.runId)).filter(({ kind }) => kind === "AUDIT");
    expect(audits).toEqual([
      lostCall("integrity:answer_interrupted"),
      { kind: "AUDIT", auditResultId: live[0].id, metadata: null },
    ]);
  });

  it("leaves the old result as it was when PostgreSQL stores fewer findings than the report has", async () => {
    const run = await seedAuditedDomain();
    const before = await storedReport(run.runId);
    const skipped = `Skipped by the test ${crypto.randomUUID()}`;
    await skipFindingInsertsWith(skipped);

    await expect(
      reaudit(run, {
        content: syntheticReport({ domain: DOMAIN, findings: [{ ...M_01, title: skipped }, L_01] }),
        completion: COMPLETE,
      }),
    ).rejects.toThrow("Stored 1 of 2 findings");

    expect(await storedReport(run.runId)).toEqual(before);
    expect(await paidCalls(run.runId)).toEqual([lostCall("persist_failed")]);
    expect(mocks.sendPromptViaCli).toHaveBeenCalledTimes(1);
  });
});

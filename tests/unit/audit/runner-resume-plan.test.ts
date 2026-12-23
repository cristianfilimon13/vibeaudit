// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma, type AuditDomain } from "@/generated/prisma";

// A continued run against a small in-memory database: the run, its results and
// their findings keep their state from the resume gate to the finalize step.
// The audit engine is a mock, so a call to it is a domain paid for again.

interface ResultRow {
  id: string;
  auditPromptId: string;
  grade: string | null;
  gradeRefined: string | null;
  findingsCompleteAt: Date | null;
  createdAt: Date;
  deletedAt: Date | null;
  auditPrompt: { domain: AuditDomain };
}

interface FindingRow {
  id: string;
  auditResultId: string;
  deletedAt: Date | null;
}

/** The filters on a result that the runner uses. The run is always the same one. */
interface ResultWhere {
  id?: string;
  auditPromptId?: string | { not: string };
  deletedAt?: Date | null;
  OR?: ResultWhere[];
}

const db = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  project: {} as Record<string, unknown>,
  prompts: [] as { id: string; domain: string }[],
  results: [] as unknown[],
  findings: [] as unknown[],
  runUpdate: vi.fn(),
  runUpdateMany: vi.fn(),
  usageUpdate: vi.fn(),
  keySource: "byok",
  assertWithinCap: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const results = () => db.results as ResultRow[];
  const findings = () => db.findings as FindingRow[];
  const live = () => results().filter((row) => row.deletedAt === null);
  const matches = (row: ResultRow, where: ResultWhere): boolean => {
    const { id, auditPromptId, deletedAt, OR } = where;
    if (id !== undefined && row.id !== id) return false;
    if (typeof auditPromptId === "string" && row.auditPromptId !== auditPromptId) return false;
    if (typeof auditPromptId === "object" && row.auditPromptId === auditPromptId.not) return false;
    if (deletedAt !== undefined && row.deletedAt?.getTime() !== deletedAt?.getTime()) return false;
    return OR === undefined || OR.some((option) => matches(row, option));
  };
  const prisma = {
    auditRun: {
      findUnique: async () => ({ ...db.run, project: db.project, results: live() }),
      update: async (args: { data: object }) => {
        db.runUpdate(args.data);
        Object.assign(db.run, args.data);
      },
      updateMany: async (args: { data: object }) => {
        db.runUpdateMany(args.data);
        Object.assign(db.run, args.data);
        return { count: 1 };
      },
    },
    auditPrompt: { findMany: async () => db.prompts },
    auditResult: {
      findMany: async () => live(),
      findFirst: async ({ where }: { where: { auditPromptId: string } }) =>
        live().find((row) => row.auditPromptId === where.auditPromptId) ?? null,
      create: async ({ data }: { data: Partial<ResultRow> & { auditPromptId: string } }) => {
        if (live().some((row) => row.auditPromptId === data.auditPromptId)) {
          throw new Error("Unique constraint failed on the live result of a prompt");
        }
        const prompt = db.prompts.find(({ id }) => id === data.auditPromptId);
        const row = {
          grade: null,
          gradeRefined: null,
          findingsCompleteAt: null,
          ...data,
          id: `new-${data.auditPromptId}`,
          createdAt: new Date(),
          deletedAt: null,
          auditPrompt: { domain: prompt?.domain as AuditDomain },
        };
        results().push(row);
        return { id: row.id };
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<ResultRow> }) => {
        const row = results().find(({ id }) => id === where.id);
        return Object.assign(row ?? {}, data);
      },
      updateMany: async ({ where, data }: { where: ResultWhere; data: Partial<ResultRow> }) => {
        const rows = results().filter((row) => matches(row, where));
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
    },
    finding: {
      groupBy: async () => [],
      updateMany: async ({ where, data }: {
        where: { auditResultId?: string; auditResult?: ResultWhere };
        data: Partial<FindingRow>;
      }) => {
        const resultIds = where.auditResult
          ? results().filter((row) => matches(row, where.auditResult!)).map(({ id }) => id)
          : [where.auditResultId];
        const rows = findings().filter(
          (row) => row.deletedAt === null && resultIds.includes(row.auditResultId)
        );
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
    },
    acceptedRisk: { findMany: async () => [] },
    apiUsage: {
      findMany: async ({ where }: { where: { auditResultId: string } }) => [
        { id: `usage-${where.auditResultId}`, metadata: null },
      ],
      update: db.usageUpdate,
      aggregate: async () => ({ _sum: {} }),
    },
    $transaction: async (operation: (tx: unknown) => Promise<unknown>) => operation(prisma),
  };
  return { prisma };
});

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ AUDIT_GRAPH_INDEXING_ENABLED: false }),
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ get: async () => null, set: async () => "OK" }),
}));
vi.mock("@/lib/repo/git-head", () => ({ readRepoRootHeadSha: async () => "sha-current" }));
vi.mock("@/lib/github/repo-manager", () => ({ resolveLocalPath: () => process.cwd() }));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => {} }));
vi.mock("@/lib/github/fetch-project", () => ({ fetchLatestForProject: async () => {} }));
vi.mock("@/lib/usage/record", () => ({ recordUsage: vi.fn() }));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({
    engine: "claude_api",
    backend: "claude_api",
    source: "auto",
  }),
}));
// A user's own key keeps the spend cap out of a run. A case that tests the cap
// sets the instance key.
vi.mock("@/lib/audit/anthropic-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/anthropic-key")>()),
  resolveClaudeKeyForRun: async () => ({ source: db.keySource, apiKey: "sk-test" }),
}));
vi.mock("@/lib/usage/enforce", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/usage/enforce")>()),
  estimateJobCost: () => new Prisma.Decimal(1),
  assertWithinCap: db.assertWithinCap,
}));
vi.mock("@/lib/audit/context-builder", () => ({
  buildContext: async () => "## context",
  createContextSession: () => ({}),
}));
vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: async () => ({ findings: [], diagnostics: [], results: [] }),
  renderStaticAnalyzerEvidence: () => "",
  findingsForDomain: () => [],
  persistStaticFindingsForResult: async () => 0,
}));
vi.mock("@/lib/audit/phase-detector", () => ({ detectAuditPhases: vi.fn() }));
vi.mock("@/lib/audit/claude-client", () => ({ sendPrompt: vi.fn() }));

import { sendPrompt } from "@/lib/audit/claude-client";
import { detectAuditPhases } from "@/lib/audit/phase-detector";
import { runAudit } from "@/lib/audit/runner";
import { log } from "@/lib/logger";

const COMPLETED_AT = new Date("2026-12-01T10:00:00Z");

let rowCount = 0;

/** A finished audit. The runner stores the canonical grade in `gradeRefined`. */
function evaluated(domain: AuditDomain, overrides?: Partial<ResultRow>): ResultRow {
  rowCount += 1;
  return {
    id: `result-${domain}-${rowCount}`,
    auditPromptId: `prompt-${domain}`,
    grade: null,
    gradeRefined: "B",
    findingsCompleteAt: COMPLETED_AT,
    createdAt: new Date(COMPLETED_AT.getTime() + rowCount * 1000),
    deletedAt: null,
    auditPrompt: { domain },
    ...overrides,
  };
}

/** The placeholder the runner writes when a domain exhausts its attempts. */
function failed(domain: AuditDomain, overrides?: Partial<ResultRow>): ResultRow {
  return evaluated(domain, { gradeRefined: null, findingsCompleteAt: null, ...overrides });
}

function staticFinding(auditResultId: string): FindingRow {
  return { id: `finding-${auditResultId}`, auditResultId, deletedAt: null };
}

function activePrompts(...domains: AuditDomain[]) {
  db.prompts = domains.map((domain) => ({
    id: `prompt-${domain}`,
    domain,
    name: domain,
    content: `Audit ${domain}`,
    version: 1,
    promptConfigs: [],
  }));
}

function projectPhases(...phases: AuditDomain[][]) {
  db.project.config = { auditPhases: { phases, detectedAt: "2026-12-01T00:00:00.000Z" } };
}

function auditedDomains() {
  return vi.mocked(sendPrompt).mock.calls.map(([, message]) => /^Domain: (\w+)/.exec(String(message))?.[1]);
}

function planWrites() {
  return db.runUpdate.mock.calls.map(([data]) => data).filter((data) => "phasePlan" in data);
}

function currentPhases() {
  return db.runUpdate.mock.calls
    .map(([data]) => data)
    .filter((data) => "currentPhase" in data)
    .map((data) => data.currentPhase);
}

function warnedDomains() {
  return vi
    .mocked(log.warn)
    .mock.calls.filter(([message]) => message === "[AuditRunner] Domain cannot run again, its result stays as it is")
    .map(([, fields]) => fields);
}

async function run(continueRun: boolean) {
  await runAudit("run-1", { continueRun, signal: new AbortController().signal });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.run = {
    id: "run-1",
    status: "RUNNING",
    branch: "main",
    headSha: null,
    retryCount: 1,
    keySource: "byok",
    engine: "claude_api",
    engineModel: null,
    previousRunId: null,
    phasePlan: null,
  };
  db.project = {
    id: "project-1",
    name: "Project",
    repoType: "filesystem",
    repoPath: "/repo",
    branch: "main",
    userId: "user-1",
    useByok: true,
    monthlyUsdCap: null,
  };
  db.results = [];
  db.findings = [];
  db.keySource = "byok";
  db.assertWithinCap.mockResolvedValue({ ok: true, atWarningThreshold: false, effectiveCap: null });
  projectPhases(["SECURITY"], ["TESTING", "DEVOPS"]);
  activePrompts("SECURITY", "TESTING", "DEVOPS");
  vi.mocked(sendPrompt).mockResolvedValue({
    content: "# Report\n\n## Coverage",
    tokensUsed: 10,
    durationMs: 5,
    inputTokens: 5,
    outputTokens: 5,
    model: "claude-sonnet-5",
  });
});

describe("a continued run keeps the plan it saved", () => {
  it("still expects a planned domain whose prompt is no longer active", async () => {
    const plan = [["SECURITY"], ["TESTING", "DEVOPS"]];
    db.run.phasePlan = plan;
    db.results = [evaluated("SECURITY"), evaluated("TESTING")];
    activePrompts("SECURITY", "TESTING");

    await run(true);

    expect(planWrites()).toEqual([]);
    expect(db.run.phasePlan).toEqual(plan);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(warnedDomains()).toEqual([{ auditRunId: "run-1", domain: "DEVOPS" }]);
    expect(db.run).toMatchObject({
      overallGradeRefined: null,
      overallCleanupEffort: null,
      errorMessage: "2/3 domains completed successfully",
    });
  });

  it("walks the saved phases in their order, not the phases of the project", async () => {
    db.run.phasePlan = [["DEVOPS"], [], ["TESTING"], ["SECURITY"]];

    await run(true);

    expect(auditedDomains()).toEqual(["DEVOPS", "TESTING", "SECURITY"]);
    expect(currentPhases()).toEqual([1, 2, 3, 4]);
    expect(planWrites()).toEqual([]);
  });

  it("does not pay for a phase detection it would not use", async () => {
    db.run.phasePlan = [["SECURITY"]];
    db.project.config = null;

    await run(true);

    expect(detectAuditPhases).not.toHaveBeenCalled();
    expect(auditedDomains()).toEqual(["SECURITY"]);
  });

  // An older run can store a domain twice. The second visit would pay again and
  // then fail on the live result of the first.
  it("audits a domain that the plan repeats once, in its first phase", async () => {
    const plan = [["SECURITY", "SECURITY"], ["TESTING", "SECURITY"], ["TESTING"]];
    db.run.phasePlan = plan;

    await run(true);

    expect(auditedDomains()).toEqual(["SECURITY", "TESTING"]);
    expect(currentPhases()).toEqual([1, 2, 3]);
    expect(db.run.phasePlan).toEqual(plan);
  });

  it("estimates the cost of the domains it can audit, not of every planned one", async () => {
    db.keySource = "managed";
    db.run.phasePlan = [["SECURITY", "DEVOPS"], ["LOGGING"], ["TESTING", "SECURITY"]];
    activePrompts("SECURITY", "TESTING");

    await run(true);

    // One domain in the first phase, none in the second, one in the third.
    expect(db.assertWithinCap.mock.calls.map(([{ estimatedCost }]) => Number(estimatedCost))).toEqual([1, 1]);
    expect(auditedDomains()).toEqual(["SECURITY", "TESTING"]);
  });

  it("records the engine of a run that names none, without the plan", async () => {
    db.run.phasePlan = [["SECURITY"]];
    db.run.engine = null;

    await run(true);

    expect(db.runUpdate).toHaveBeenCalledWith({ engine: "claude_api" });
    expect(planWrites()).toEqual([]);
  });

  // Controls: without a plan to keep, the runner builds one.
  it.each([
    ["no plan", null],
    ["a plan that is not a list", { phases: [] }],
    ["a plan with an unknown domain", [["SECURITY"], ["NOT_A_DOMAIN"]]],
  ])("builds and saves the plan of a run with %s", async (_label, phasePlan) => {
    db.run.phasePlan = phasePlan;
    activePrompts("SECURITY", "TESTING");

    await run(true);

    expect(planWrites()).toEqual([{ phasePlan: [["SECURITY"], ["TESTING"]] }]);
    expect(auditedDomains()).toEqual(["SECURITY", "TESTING"]);
  });

  it("builds the plan of a run that starts over, whatever is stored", async () => {
    db.run.phasePlan = [["DEVOPS"]];

    await run(false);

    expect(planWrites()).toEqual([{ phasePlan: [["SECURITY"], ["TESTING", "DEVOPS"]] }]);
    expect(auditedDomains()).toEqual(["SECURITY", "TESTING", "DEVOPS"]);
  });
});

describe("a continued run cleans up only what it audits again", () => {
  beforeEach(() => {
    db.run.phasePlan = [["SECURITY"], ["TESTING", "DEVOPS"]];
  });

  it("keeps the result and the findings of a failed domain without an active prompt", async () => {
    const devops = failed("DEVOPS");
    const finding = staticFinding(devops.id);
    db.results = [evaluated("SECURITY"), evaluated("TESTING"), devops];
    db.findings = [finding];
    activePrompts("SECURITY", "TESTING");

    await run(true);

    expect(devops.deletedAt).toBeNull();
    expect(finding.deletedAt).toBeNull();
    expect(db.usageUpdate).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(warnedDomains()).toEqual([{ auditRunId: "run-1", domain: "DEVOPS" }]);
    expect(db.run).toMatchObject({
      overallGradeRefined: null,
      errorMessage: "2/3 domains completed successfully",
    });
  });

  // The walk does not reach this domain, so a deleted result would take the
  // domain out of the run and the run would read as complete.
  it("keeps the failed result of a domain outside the plan", async () => {
    const logging = failed("LOGGING");
    db.results = [evaluated("SECURITY"), evaluated("TESTING"), evaluated("DEVOPS"), logging];
    activePrompts("SECURITY", "TESTING", "DEVOPS", "LOGGING");

    await run(true);

    expect(logging.deletedAt).toBeNull();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(warnedDomains()).toEqual([{ auditRunId: "run-1", domain: "LOGGING" }]);
    expect(db.run).toMatchObject({ errorMessage: "3/4 domains completed successfully" });
  });

  // Control: the retry of a domain the run can audit.
  it("replaces a failed result and audits its domain once", async () => {
    const devops = failed("DEVOPS");
    const finding = staticFinding(devops.id);
    db.results = [evaluated("SECURITY"), evaluated("TESTING"), devops];
    db.findings = [finding];

    await run(true);

    expect(devops.deletedAt).toBeInstanceOf(Date);
    expect(finding.deletedAt).toBeInstanceOf(Date);
    expect(db.usageUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: `usage-${devops.id}` },
      data: { metadata: { lostWork: true, trigger: "watchdog_requeue", domain: "DEVOPS" } },
    });
    expect(auditedDomains()).toEqual(["DEVOPS"]);
    expect(warnedDomains()).toEqual([]);
    expect(db.run).toMatchObject({ overallGradeRefined: "B", errorMessage: null });
  });

  it("audits again a failed domain that has a grade from its static findings", async () => {
    const devops = failed("DEVOPS", { gradeRefined: "C" });
    db.results = [evaluated("SECURITY"), evaluated("TESTING"), devops];

    await run(true);

    expect(devops.deletedAt).toBeInstanceOf(Date);
    expect(auditedDomains()).toEqual(["DEVOPS"]);
  });

  it("audits a domain again when its newest result failed, and keeps the older one", async () => {
    const older = evaluated("DEVOPS", { auditPromptId: "prompt-DEVOPS-old" });
    const newest = failed("DEVOPS");
    db.results = [newest, evaluated("SECURITY"), evaluated("TESTING"), older];

    await run(true);

    expect(auditedDomains()).toEqual(["DEVOPS"]);
    expect(newest.deletedAt).toBeInstanceOf(Date);
    expect(older.deletedAt).toBeNull();
  });

  it("does not touch an older failed result when the newest one is valid", async () => {
    const older = failed("DEVOPS", { auditPromptId: "prompt-DEVOPS-old" });
    db.results = [older, evaluated("SECURITY"), evaluated("TESTING"), evaluated("DEVOPS")];

    await run(true);

    expect(sendPrompt).not.toHaveBeenCalled();
    expect(older.deletedAt).toBeNull();
    expect(db.usageUpdate).not.toHaveBeenCalled();
    expect(db.run).toMatchObject({ overallGradeRefined: "B", errorMessage: null });
  });
});

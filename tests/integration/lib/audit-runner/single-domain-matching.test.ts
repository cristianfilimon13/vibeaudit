import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuditDomain } from "@/generated/prisma";
import { runSingleDomain } from "@/lib/audit/runner";
import { log } from "@/lib/logger";

const {
  auditResultFindFirst,
  auditResultFindMany,
  auditRunUpdateMany,
  auditRunFindFirst,
  auditRunFindUnique,
  env,
  refineAuditRun,
  runDomainMatch,
  sendAudit,
  withHeartbeat,
} = vi.hoisted(() => ({
  auditResultFindFirst: vi.fn(),
  auditResultFindMany: vi.fn(),
  auditRunUpdateMany: vi.fn(),
  auditRunFindFirst: vi.fn(),
  auditRunFindUnique: vi.fn(),
  env: { AUDIT_GRAPH_INDEXING_ENABLED: false, AUDIT_DOMAIN_MATCH_ENABLED: true },
  refineAuditRun: vi.fn(),
  runDomainMatch: vi.fn(),
  sendAudit: vi.fn(),
  withHeartbeat: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: { findFirst: vi.fn().mockResolvedValue({
      id: "project-1",
      userId: "user-1",
      name: "Fixture App",
      repoType: "filesystem",
      repoPath: "/tmp/fixture",
      branch: "main",
    }) },
    auditPrompt: { findFirst: vi.fn().mockResolvedValue({
      id: "prompt-1",
      domain: "ACCESSIBILITY",
      name: "Accessibility",
      content: "Audit accessibility",
      version: 1,
    }) },
    auditRun: {
      findFirst: auditRunFindFirst,
      findUnique: auditRunFindUnique,
      updateMany: auditRunUpdateMany,
    },
    auditResult: { findFirst: auditResultFindFirst, findMany: auditResultFindMany },
    finding: { groupBy: vi.fn().mockResolvedValue([]) },
    $transaction: async (write: (tx: object) => Promise<unknown>) => write({
      finding: { updateMany: vi.fn() },
      auditResult: {
        updateMany: vi.fn(),
        create: vi.fn().mockResolvedValue({ id: "new-result" }),
        update: vi.fn().mockResolvedValue({ id: "new-result" }),
      },
    }),
  },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/env", () => ({ validateEnv: () => env }));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi.fn().mockResolvedValue({ engine: "openrouter" }),
}));
vi.mock("@/lib/audit/openrouter-client", () => ({ sendPromptViaOpenRouter: sendAudit }));
vi.mock("@/lib/audit/parser", () => ({
  parseAuditResult: vi.fn().mockReturnValue({
    findings: [],
    diagnostic: {
      openers: 0,
      imported: 0,
      exactDuplicates: 0,
      legacyCollapsed: 0,
      skippedPositive: 0,
      unimportedRefs: [],
      declaredTotal: null,
      zeroDeclared: false,
      endsWithCoverage: true,
    },
  }),
}));
vi.mock("@/lib/audit/run-heartbeat", () => ({ withAuditRunHeartbeat: withHeartbeat }));
vi.mock("@/lib/audit/refinement", () => ({ refineAuditRun }));
vi.mock("@/lib/audit/domain-match/service", () => ({ runDomainMatch }));
vi.mock("@/lib/repo/fs-working-copy", () => ({
  materializeFsWorkingCopy: vi.fn(),
  resolveFsWorkingCopy: vi.fn().mockReturnValue("/tmp/fixture"),
  isGitSource: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/github/repo-manager", () => ({ resolveLocalPath: () => "/tmp/fixture" }));
vi.mock("@/lib/audit/static-analyzers", () => ({
  findingsForDomain: () => [],
  persistStaticFindingsForResult: vi.fn(),
  renderStaticAnalyzerEvidence: () => "",
  runStaticAnalyzers: vi.fn(),
}));
vi.mock("@/lib/usage/record", () => ({ recordUsage: vi.fn() }));

const certified = {
  grade: null,
  gradeRefined: "B",
  findingsCompleteAt: new Date("2026-11-30T12:00:00Z"),
};
const previous = { id: "old-result", ...certified };
const current = { id: "new-result", ...certified, deletedAt: null };
const audited = (domain: AuditDomain, gradeRefined = "B") => ({
  ...certified,
  id: `result-${domain}`,
  gradeRefined,
  createdAt: new Date("2026-11-30T12:00:00Z"),
  auditPrompt: { domain },
});
const skippedPhases = ["preparing", "auditing", "checking", "scoring"];
const matchPhases = ["preparing", "auditing", "checking", "matching", "scoring"];
const engineModel = "xiaomi/mimo-v2.5-pro";

type MatchCandidate = {
  id: string;
  grade: null;
  gradeRefined: string | null;
  findingsCompleteAt: Date | null;
};
let previousLive: MatchCandidate | null;
let previousRetired: boolean;
let currentMatchable: MatchCandidate | null;
let heartbeatActive: boolean;

async function reaudit() {
  const onPhase = vi.fn();
  await runSingleDomain("project-1", AuditDomain.ACCESSIBILITY, {
    auditRunId: "run-1",
    engine: "openrouter",
    engineModel,
    onPhase,
  });
  return onPhase;
}

beforeEach(() => {
  vi.clearAllMocks();
  env.AUDIT_DOMAIN_MATCH_ENABLED = true;
  previousLive = previous;
  previousRetired = true;
  currentMatchable = current;
  heartbeatActive = false;
  auditRunFindFirst.mockResolvedValue({
    id: "run-1",
    status: "COMPLETED",
    engine: "codex_cli",
    keySource: "managed",
  });
  auditRunUpdateMany.mockResolvedValue({ count: 1 });
  auditRunFindUnique.mockResolvedValue({ phasePlan: [["ACCESSIBILITY"]] });
  auditResultFindMany.mockResolvedValue([audited("ACCESSIBILITY")]);
  auditResultFindFirst.mockImplementation(async ({ where, select }) => {
    if (where.id === previous.id) {
      return previousRetired ? { id: previous.id, deletedAt: new Date() } : null;
    }
    if (where.id === current.id) return currentMatchable;
    return select.findingsCompleteAt ? previousLive : current;
  });
  sendAudit.mockResolvedValue({
    content: "# Report", model: engineModel, inputTokens: 10, outputTokens: 5,
    tokensUsed: 15, durationMs: 1000,
  });
  withHeartbeat.mockImplementation(async (_runId, audit) => {
    heartbeatActive = true;
    try {
      return await audit();
    } finally {
      heartbeatActive = false;
    }
  });
  runDomainMatch.mockImplementation(async () => {
    expect(heartbeatActive).toBe(false);
    return { status: "COMPLETED", matchId: "match-1", pairs: [], marksMoved: 0 };
  });
});

describe("runSingleDomain result matching", () => {
  it("matches the certified, replaced result after refinement and before scoring", async () => {
    const onPhase = await reaudit();

    expect(onPhase.mock.calls.map(([phase]) => phase)).toEqual(matchPhases);
    expect(auditResultFindFirst).toHaveBeenNthCalledWith(1, {
      where: { auditRunId: "run-1", auditPromptId: "prompt-1", deletedAt: null },
      orderBy: { createdAt: "desc" },
      select: { id: true, grade: true, gradeRefined: true, findingsCompleteAt: true },
    });
    expect(auditResultFindFirst.mock.invocationCallOrder[0]).toBeLessThan(
      onPhase.mock.invocationCallOrder[1],
    );
    expect(auditResultFindFirst).toHaveBeenNthCalledWith(3, {
      where: { id: "old-result", deletedAt: { not: null } },
      select: { id: true },
    });
    expect(auditResultFindFirst).toHaveBeenNthCalledWith(4, {
      where: { id: "new-result", auditRunId: "run-1", auditPromptId: "prompt-1", deletedAt: null },
      select: { id: true, grade: true, gradeRefined: true, findingsCompleteAt: true },
    });
    expect(refineAuditRun.mock.invocationCallOrder[0]).toBeLessThan(
      auditResultFindFirst.mock.invocationCallOrder[3],
    );
    expect(refineAuditRun.mock.invocationCallOrder[0]).toBeLessThan(
      onPhase.mock.invocationCallOrder[3],
    );
    expect(runDomainMatch).toHaveBeenCalledExactlyOnceWith({
      auditRunId: "run-1",
      newerResultId: "new-result",
      olderResultId: "old-result",
      trigger: "REAUDIT",
      engine: "openrouter",
      engineModel,
      keySource: "managed",
    });
    expect(runDomainMatch.mock.invocationCallOrder[0]).toBeGreaterThan(
      onPhase.mock.invocationCallOrder[3],
    );
    expect(runDomainMatch.mock.invocationCallOrder[0]).toBeLessThan(
      onPhase.mock.invocationCallOrder[4],
    );
    expect(log.error).not.toHaveBeenCalled();
  });

  it.each([
    ["there was no previous result", () => { previousLive = null; }],
    ["the previous result was uncertified", () => {
      previousLive = { ...previous, findingsCompleteAt: null };
    }],
    ["the previous result had no grade", () => {
      previousLive = { ...previous, gradeRefined: null };
    }],
    ["the previous result remains live", () => { previousRetired = false; }],
    ["the new result was uncertified", () => {
      currentMatchable = { ...current, findingsCompleteAt: null };
    }],
    ["the new result had no grade", () => {
      currentMatchable = { ...current, gradeRefined: null };
    }],
    ["matching is disabled", () => { env.AUDIT_DOMAIN_MATCH_ENABLED = false; }],
  ] as const)("skips matching when %s", async (_reason, setFixture) => {
    setFixture();

    const onPhase = await reaudit();

    expect(onPhase.mock.calls.map(([phase]) => phase)).toEqual(skippedPhases);
    expect(runDomainMatch).not.toHaveBeenCalled();
  });

  it.each(["returns FAILED", "throws"] as const)(
    "scores and completes the re-audit when matching %s",
    async (failure) => {
      if (failure === "throws") {
        runDomainMatch.mockRejectedValueOnce(new Error("Matching unavailable"));
      } else {
        runDomainMatch.mockResolvedValueOnce({
          status: "FAILED",
          matchId: "match-1",
          errorCode: "ENGINE",
          errorMessage: "Matching unavailable",
        });
      }

      const onPhase = await reaudit();

      expect(onPhase.mock.calls.map(([phase]) => phase)).toEqual(matchPhases);
      expect(log.error).toHaveBeenCalledExactlyOnceWith(
        "[AuditRunner] Single domain finding match failed",
        expect.objectContaining({
          auditRunId: "run-1",
          olderResultId: "old-result",
          newerResultId: "new-result",
          ...(failure === "throws"
            ? { error: "Matching unavailable" }
            : { errorCode: "ENGINE", errorMessage: "Matching unavailable" }),
        }),
      );
      expect(auditRunUpdateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        data: expect.objectContaining({ status: "COMPLETED" }),
      }));
    },
  );
});

// The run finished without every domain, so it has no overall grade and its
// public note says how many domains it has.
describe("runSingleDomain overall grade", () => {
  it("grades the run and clears the note when the last domain is audited", async () => {
    auditRunFindUnique.mockResolvedValue({ phasePlan: [["SECURITY"], ["ACCESSIBILITY"]] });
    auditResultFindMany.mockResolvedValue([audited("SECURITY", "D"), audited("ACCESSIBILITY")]);

    await reaudit();

    expect(auditRunUpdateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "COMPLETED", overallGradeRefined: "D", overallCleanupEffort: "XS", errorMessage: null,
      }),
    }));
  });

  it("keeps the run without a grade and updates the note when a domain is still missing", async () => {
    auditRunFindUnique.mockResolvedValue({
      phasePlan: [["SECURITY", "DEVOPS"], ["ACCESSIBILITY"]],
    });
    auditResultFindMany.mockResolvedValue([audited("SECURITY"), audited("ACCESSIBILITY")]);

    await reaudit();

    expect(auditRunUpdateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "COMPLETED",
        overallGradeRefined: null,
        overallCleanupEffort: null,
        errorMessage: "2/3 domains completed successfully",
      }),
    }));
  });

  it("grades a run without a plan on the domains of its results", async () => {
    auditRunFindUnique.mockResolvedValue({ phasePlan: null });

    await reaudit();

    expect(auditRunUpdateMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      data: expect.objectContaining({ overallGradeRefined: "B", errorMessage: null }),
    }));
  });
});

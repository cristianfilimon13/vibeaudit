import { beforeEach, describe, expect, it, vi } from "vitest";
import { FindingStatus } from "@/generated/prisma";

// Central invariant guard:
//   (1) the FIXED write path (applyVerificationResults) NEVER mutates the frozen
//       grade fields (AuditResult.gradeRefined / AuditRun.overallGradeRefined) —
//       it only touches the `finding` table. If someone later "helpfully" wires a
//       grade recompute into that transaction, this test fails.
//   (2) the live grade derivation moves OPEN→FIXED but stays put on RESOLVED.
//   (3) a domain without a finished audit never reads as improved.

const mockFindingUpdateMany = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockAuditResultUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    finding: {
      updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
    },
    auditResult: { update: (...args: unknown[]) => mockAuditResultUpdate(...args) },
    auditRun: { update: (...args: unknown[]) => mockAuditRunUpdate(...args) },
    $transaction: (callback: (client: unknown) => unknown) => mockTransaction(callback),
  },
}));

import { applyVerificationResults } from "@/lib/findings/bulk-actions";
import {
  frozenOverallGrade,
  isEvaluatedResult,
  runCoverage,
  type CoverageResult,
} from "@/lib/audit/run-coverage";
import { deriveLiveGrade, isGradeImproved, type LiveGradeFinding } from "@/lib/findings/live-grade";
import type { RescanResult } from "@/lib/audit/rescan";

beforeEach(() => {
  vi.clearAllMocks();
  // A transaction client that exposes auditResult/auditRun so we can prove they
  // are never written by the FIXED path.
  mockTransaction.mockImplementation((callback: (client: unknown) => unknown) =>
    callback({
      finding: { updateMany: mockFindingUpdateMany, groupBy: mockFindingGroupBy },
      auditResult: { update: mockAuditResultUpdate },
      auditRun: { update: mockAuditRunUpdate },
    })
  );
  mockFindingUpdateMany.mockResolvedValue({ count: 1 });
  mockFindingGroupBy.mockResolvedValue([]);
});

describe("frozen grade is never written by the FIXED path", () => {
  it("transitions the finding to FIXED without touching frozen grade fields", async () => {
    await applyVerificationResults({
      runId: "run-1",
      findings: [{ id: "f1" }],
      results: [{ findingId: "f1", verdict: "FIXED", evidence: null }] as RescanResult[],
      trigger: "manual",
    });

    expect(mockFindingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: FindingStatus.FIXED }),
      })
    );
    // The frozen verdict (gradeRefined / overallGradeRefined) is immutable here.
    expect(mockAuditResultUpdate).not.toHaveBeenCalled();
    expect(mockAuditRunUpdate).not.toHaveBeenCalled();
  });
});

describe("live grade reacts only to verified fixes", () => {
  const completedAt = new Date("2026-12-01T10:00:00.000Z");
  const certified: CoverageResult = {
    id: "r1",
    grade: null,
    gradeRefined: "E",
    findingsCompleteAt: completedAt,
    createdAt: completedAt,
    auditPrompt: { domain: "SECURITY" },
  };
  const run = { status: "COMPLETED" as const, overallGrade: null, overallGradeRefined: "E" };

  // What the run page reads: the live grade next to the frozen one.
  function gradesOf(result: CoverageResult, findings: LiveGradeFinding[]) {
    const coverage = runCoverage([["SECURITY"]], [result]);
    return {
      live: deriveLiveGrade(
        [{ auditResultId: result.id, evaluated: isEvaluatedResult(result) }],
        findings,
        coverage
      ),
      baselineGrade: frozenOverallGrade(run, coverage),
    };
  }

  const critical = (status: string): LiveGradeFinding => ({
    auditResultId: "r1",
    severity: "CRITICAL",
    status,
    visibleInReport: true,
  });

  it("goes from E to A once the finding is FIXED, and leaves the baseline at E", () => {
    const before = gradesOf(certified, [critical("OPEN")]);
    const after = gradesOf(certified, [critical("FIXED")]);

    expect(before.live.overall.grade).toBe("E");
    expect(after.live.overall.grade).toBe("A");
    expect(before.baselineGrade).toBe("E");
    expect(after.baselineGrade).toBe("E");
    expect(isGradeImproved(after.live.overall.grade, after.baselineGrade)).toBe(true);
  });

  it("stays at E while the finding is only RESOLVED (unverified)", () => {
    const { live, baselineGrade } = gradesOf(certified, [critical("RESOLVED")]);

    expect(live.overall.grade).toBe("E");
    expect(isGradeImproved(live.overall.grade, baselineGrade)).toBe(false);
  });

  it("shows no improvement on a failed domain when its static finding is FIXED", () => {
    // Refinement graded the failed domain from its static finding alone.
    const failed = { ...certified, findingsCompleteAt: null };
    const { live, baselineGrade } = gradesOf(failed, [critical("FIXED")]);

    expect(live.domains.r1.grade).toBeNull();
    expect(live.overall.grade).toBeNull();
    expect(baselineGrade).toBeNull();
    // Against the stored letters too: the live side has no grade to improve on.
    expect(isGradeImproved(live.domains.r1.grade, failed.gradeRefined)).toBe(false);
    expect(isGradeImproved(live.overall.grade, run.overallGradeRefined)).toBe(false);
  });
});

// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditDomain, FindingSeverity } from "@/generated/prisma";

// A run in PARSING owes only its aggregate fields, so it reaches the finalize
// step on stored rows: no checkout, no engine and no domain audit.

interface ResultRow {
  id: string;
  grade: string | null;
  gradeRefined: string | null;
  findingsCompleteAt: Date | null;
  createdAt: Date;
  markdownRaw: string;
  auditPrompt: { domain: AuditDomain };
}

const db = vi.hoisted(() => ({
  run: null as Record<string, unknown> | null,
  results: [] as unknown[],
  findings: [] as { auditResultId: string; severity: string; reviewedSeverity: string | null }[],
  updateMany: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: { findUnique: async () => db.run, updateMany: db.updateMany },
    auditResult: { findMany: async () => db.results },
    finding: { groupBy: async () => severityGroups(db.findings) },
  },
}));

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

import { runAudit } from "@/lib/audit/runner";
import { severityGroups } from "@tests/helpers/severity-groups";

let rowCount = 0;

/** A finished audit. The runner stores the canonical grade in `gradeRefined`. */
function evaluated(domain: AuditDomain, gradeRefined = "B", markdownRaw = "# Report"): ResultRow {
  rowCount += 1;
  return {
    id: `result-${rowCount}`,
    grade: null,
    gradeRefined,
    findingsCompleteAt: new Date("2026-12-01T10:00:00Z"),
    createdAt: new Date(Date.UTC(2026, 11, 1, 10, 0, rowCount)),
    markdownRaw,
    auditPrompt: { domain },
  };
}

/** The placeholder the runner writes when a domain exhausts its attempts. */
function failed(domain: AuditDomain): ResultRow {
  return {
    ...evaluated(domain),
    gradeRefined: null,
    findingsCompleteAt: null,
    markdownRaw: `# ${domain} Audit Failed\n\nError: Domain audit failed.`,
  };
}

function finding(auditResultId: string, severity: FindingSeverity) {
  return { auditResultId, severity, reviewedSeverity: null };
}

async function finalize(phasePlan: AuditDomain[][] | null, results: ResultRow[]) {
  db.run = { id: "run-1", status: "PARSING", phasePlan, project: {}, results: [] };
  db.results = results;
  await runAudit("run-1", { continueRun: true, signal: new AbortController().signal });
  expect(db.updateMany).toHaveBeenCalledTimes(1);
  return db.updateMany.mock.calls[0][0].data as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  db.findings = [];
  db.updateMany.mockResolvedValue({ count: 1 });
});

describe("finalizing a run counts the domains it set out to audit", () => {
  it("gives no overall grade when a planned domain left no result", async () => {
    const data = await finalize(
      [["SECURITY"], ["PERFORMANCE", "DEVOPS"]],
      [evaluated("SECURITY"), evaluated("PERFORMANCE", "D")],
    );

    expect(data).toMatchObject({
      overallGradeRefined: null,
      overallCleanupEffort: null,
      gradingModel: "ceiling_v1",
      errorMessage: "2/3 domains completed successfully",
    });
  });

  it("completes as a partial run when one of two domains failed", async () => {
    const data = await finalize(
      [["SECURITY", "PERFORMANCE"]],
      [evaluated("SECURITY"), failed("PERFORMANCE")],
    );

    expect(data).toMatchObject({
      overallGradeRefined: null,
      overallCleanupEffort: null,
      errorMessage: "1/2 domains completed successfully",
    });
  });

  it.each([
    ["failed", () => [evaluated("SECURITY"), failed("PERFORMANCE"), failed("DEVOPS")]],
    ["left no result", () => [evaluated("SECURITY")]],
    ["failed or left no result", () => [evaluated("SECURITY"), failed("DEVOPS")]],
  ])("fails the run when two of three domains %s", async (_label, results) => {
    await expect(
      finalize([["SECURITY", "PERFORMANCE", "DEVOPS"]], results()),
    ).rejects.toThrow("2/3 domains failed");

    expect(db.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty plan", [[]]],
    ["no plan", null],
  ] satisfies [string, AuditDomain[][] | null][])(
    "fails a run with zero domains and %s",
    async (_label, plan) => {
      await expect(finalize(plan, [])).rejects.toThrow("0/0 domains failed");

      expect(db.updateMany).not.toHaveBeenCalled();
    },
  );

  it("counts a finished report that quotes the failure text as a success", async () => {
    const data = await finalize(
      [["SECURITY", "PERFORMANCE"]],
      [
        evaluated("SECURITY", "B", '# Report\nThe page displays "Audit Failed".'),
        evaluated("PERFORMANCE", "C"),
      ],
    );

    expect(data).toMatchObject({ overallGradeRefined: "C" });
    expect(data).not.toHaveProperty("errorMessage");
  });

  // Controls: a complete run keeps its grade.
  it("grades a complete run at its worst domain", async () => {
    const results = [evaluated("SECURITY", "B"), evaluated("PERFORMANCE", "D")];
    db.findings = [finding(results[0].id, "LOW"), finding(results[1].id, "HIGH")];

    const data = await finalize([["SECURITY"], [], ["PERFORMANCE"]], results);

    expect(data).toEqual({
      overallGradeRefined: "D",
      overallCleanupEffort: "XS",
      gradingModel: "ceiling_v1",
    });
  });

  it("grades a run without a plan on the domains of its results", async () => {
    const data = await finalize(null, [evaluated("SECURITY", "B"), evaluated("DEVOPS", "C")]);

    expect(data).toMatchObject({ overallGradeRefined: "C" });
    expect(data).not.toHaveProperty("errorMessage");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
  },
}));

import { GET } from "@/app/api/runs/[id]/compare/[previousId]/route";
import type { AuditDomain } from "@/generated/prisma";

describe("GET /api/runs/[id]/compare/[previousId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockAuditRunFindFirst
      .mockResolvedValueOnce({
        id: "run-current",
        projectId: "project-1",
        status: "COMPLETED",
        overallGrade: "C",
        overallGradeRefined: "B",
        gradingModel: "ceiling_v1",
        completedAt: new Date("2026-05-23T00:00:00.000Z"),
        refinementRun: { status: "PARTIAL_FAILED" },
        results: [
          {
            auditPrompt: { domain: "SECURITY" },
            grade: "D",
            gradeRefined: "B",
            score: 61,
            scoreRefined: 84,
            findings: [{ id: "f-current", severity: "HIGH", title: "Only visible finding", status: "OPEN" }],
          },
        ],
      })
      .mockResolvedValueOnce({
        id: "run-previous",
        projectId: "project-1",
        status: "COMPLETED",
        overallGrade: "D",
        overallGradeRefined: "C",
        gradingModel: null,
        completedAt: new Date("2026-05-22T00:00:00.000Z"),
        refinementRun: { status: null },
        results: [
          {
            auditPrompt: { domain: "SECURITY" },
            grade: "D",
            gradeRefined: null,
            score: 62,
            scoreRefined: null,
            findings: [{ id: "f-previous", severity: "LOW", title: "Resolved finding", status: "OPEN" }],
          },
        ],
      });
  });

  it("uses refined grades and visible-only findings while exposing refinement status", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/runs/run-current/compare/run-previous"),
      { params: Promise.resolve({ id: "run-current", previousId: "run-previous" }) }
    );

    expect(res.status).toBe(200);
    expect(mockAuditRunFindFirst).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        include: expect.objectContaining({
          results: expect.objectContaining({
            include: expect.objectContaining({
              findings: expect.objectContaining({
                where: { visibleInReport: true, deletedAt: null },
              }),
            }),
          }),
        }),
      })
    );

    const body = await res.json();
    expect(body.currentRun).toMatchObject({
      id: "run-current",
      overallGrade: "B",
      gradingModel: "ceiling_v1",
    });
    expect(body.previousRun).toMatchObject({
      id: "run-previous",
      overallGrade: "C",
      gradingModel: null,
    });
    expect(body.gradeChanges).toEqual([
      {
        domain: "SECURITY",
        currentOutcome: "EVALUATED",
        previousOutcome: "EVALUATED",
        currentGrade: "B",
        previousGrade: "D",
        currentScore: 84,
        previousScore: 62,
      },
    ]);
    expect(body.refinementStatus).toEqual({
      current: "PARTIAL_FAILED",
      previous: null,
    });
    expect(body.newFindings).toHaveLength(1);
    expect(body.resolvedFindings).toHaveLength(1);
  });
});

// A run keeps the domains of its plan. A domain without a valid result has no
// grade, and an empty list there proves nothing: its audit did not look.
const PLAN: AuditDomain[][] = [["SECURITY", "DEVOPS"], ["TESTING"]];
const OLD_DATE = new Date("2026-12-01T10:00:00.000Z");

interface ResultRow {
  id: string;
  createdAt: Date;
  auditPrompt: { domain: AuditDomain };
  grade: string | null;
  gradeRefined: string | null;
  score: number | null;
  scoreRefined: number | null;
  findingsCompleteAt: Date | null;
  findings: Array<{ id: string; severity: string; title: string; status: string; lineageStatus: null }>;
}

function audited(domain: AuditDomain, titles: string[], overrides: Partial<ResultRow> = {}): ResultRow {
  return {
    id: `result-${domain}`,
    createdAt: OLD_DATE,
    auditPrompt: { domain },
    grade: null,
    gradeRefined: "C",
    score: null,
    scoreRefined: 75,
    findingsCompleteAt: OLD_DATE,
    findings: titles.map((title) => ({
      id: `${domain}:${title}`,
      severity: "HIGH",
      title,
      status: "OPEN",
      lineageStatus: null,
    })),
    ...overrides,
  };
}

// Refinement can grade a failed domain from its static findings alone.
function failed(domain: AuditDomain, titles: string[] = []): ResultRow {
  return audited(domain, titles, { gradeRefined: "A", scoreRefined: 95, findingsCompleteAt: null });
}

function run(id: string, results: ResultRow[], phasePlan: AuditDomain[][] | null = PLAN) {
  return {
    id,
    projectId: "project-1",
    previousRunId: null,
    reconciledAt: null,
    comparisonSummary: null,
    status: "COMPLETED",
    phasePlan,
    overallGrade: null,
    overallGradeRefined: "C",
    gradingModel: "ceiling_v1",
    completedAt: OLD_DATE,
    refinementRun: { status: "COMPLETED" },
    results,
  };
}

async function compare(current: ReturnType<typeof run>, previous: ReturnType<typeof run>) {
  mockAuditRunFindFirst.mockReset();
  mockAuditRunFindFirst.mockResolvedValueOnce(current).mockResolvedValueOnce(previous);
  const res = await GET(
    new NextRequest("http://localhost/api/runs/run-current/compare/run-previous"),
    { params: Promise.resolve({ id: "run-current", previousId: "run-previous" }) }
  );
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.classification).toBe("legacy");
  return body;
}

const titles = (findings: Array<{ title: string }>) => findings.map(({ title }) => title);
const row = (body: { gradeChanges: Array<{ domain: string }> }, domain: AuditDomain) =>
  body.gradeChanges.find((change) => change.domain === domain);

describe("GET compare, legacy: a domain that one run did not audit", () => {
  const previousComplete = () =>
    run("run-previous", [
      audited("SECURITY", ["SQL built from input"]),
      audited("DEVOPS", ["Container runs as root"]),
      audited("TESTING", ["No test for the login"]),
    ]);

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  });

  it("does not count its earlier findings as resolved", async () => {
    // SECURITY failed, DEVOPS left no result, TESTING was audited and is clean.
    const body = await compare(
      run("run-current", [failed("SECURITY"), audited("TESTING", [])]),
      previousComplete()
    );

    expect(titles(body.resolvedFindings)).toEqual(["No test for the login"]);
    expect(body.summary).toEqual({ newCount: 0, resolvedCount: 1, carriedCount: null });
  });

  it("does not count its findings as new when the earlier run did not audit it", async () => {
    const body = await compare(
      run("run-current", [
        audited("SECURITY", ["SQL built from input"]),
        audited("DEVOPS", ["Container runs as root"]),
        audited("TESTING", ["No test for the login", "Flaky date test"]),
      ]),
      run("run-previous", [failed("SECURITY"), audited("TESTING", ["No test for the login"])])
    );

    expect(titles(body.newFindings)).toEqual(["Flaky date test"]);
    expect(body.resolvedFindings).toEqual([]);
  });

  it("ignores a title that the other run has only in a domain that failed", async () => {
    const shared = "No rate limit";
    const withFailure = () =>
      run("run", [failed("SECURITY", [shared]), audited("TESTING", []), audited("DEVOPS", [])]);
    const withFinding = () =>
      run("run", [audited("SECURITY", []), audited("TESTING", [shared]), audited("DEVOPS", [])]);

    const added = await compare(withFinding(), withFailure());
    expect(titles(added.newFindings)).toEqual([shared]);

    const resolved = await compare(withFailure(), withFinding());
    expect(titles(resolved.resolvedFindings)).toEqual([shared]);
  });

  // One copy of a finding stays visible per file and line. When SECURITY fails, the
  // copy of another domain is the visible one, and the next complete run moves it back.
  it("does not count a finding that moved to a domain only one run audited", async () => {
    const shared = "SQL built from input";
    const withoutSecurity = () =>
      run("run", [failed("SECURITY"), audited("TESTING", [shared]), audited("DEVOPS", [])]);
    const complete = () =>
      run("run", [audited("SECURITY", [shared]), audited("TESTING", []), audited("DEVOPS", [])]);

    const afterRetry = await compare(complete(), withoutSecurity());
    expect(titles(afterRetry.resolvedFindings)).toEqual([]);
    expect(titles(afterRetry.newFindings)).toEqual([]);

    const afterFailure = await compare(withoutSecurity(), complete());
    expect(titles(afterFailure.resolvedFindings)).toEqual([]);
    expect(titles(afterFailure.newFindings)).toEqual([]);
  });

  it("has a row for every domain of the two runs, with no grade on the side that was not audited", async () => {
    const body = await compare(
      run("run-current", [failed("SECURITY", ["Static finding"]), audited("TESTING", [])]),
      previousComplete()
    );

    expect(body.gradeChanges).toEqual([
      {
        domain: "SECURITY",
        currentOutcome: "FAILED",
        previousOutcome: "EVALUATED",
        currentGrade: null,
        previousGrade: "C",
        currentScore: null,
        previousScore: 75,
      },
      {
        domain: "TESTING",
        currentOutcome: "EVALUATED",
        previousOutcome: "EVALUATED",
        currentGrade: "C",
        previousGrade: "C",
        currentScore: 75,
        previousScore: 75,
      },
      {
        domain: "DEVOPS",
        currentOutcome: "MISSING",
        previousOutcome: "EVALUATED",
        currentGrade: null,
        previousGrade: "C",
        currentScore: null,
        previousScore: 75,
      },
    ]);
  });

  it("tells a domain that was not in the run from one that left no result", async () => {
    const body = await compare(
      run("run-current", [audited("SECURITY", []), audited("LOGGING", ["Token in a log line"])], [
        ["SECURITY", "LOGGING"],
      ]),
      run("run-previous", [audited("SECURITY", []), audited("TESTING", ["No test for the login"])], [
        ["SECURITY", "TESTING"],
      ])
    );

    expect(row(body, "TESTING")).toMatchObject({ currentOutcome: null, previousOutcome: "EVALUATED" });
    expect(row(body, "LOGGING")).toMatchObject({ currentOutcome: "EVALUATED", previousOutcome: null });
    expect(body.newFindings).toEqual([]);
    expect(body.resolvedFindings).toEqual([]);
  });

  it("gives a partial run its coverage and no overall grade, even with a stored one", async () => {
    const body = await compare(
      run("run-current", [failed("SECURITY"), audited("TESTING", [])]),
      previousComplete()
    );

    expect(body.currentRun).toMatchObject({
      overallGrade: null,
      coverage: {
        planned: 3,
        evaluated: 1,
        complete: false,
        notEvaluated: [
          { domain: "SECURITY", outcome: "FAILED" },
          { domain: "DEVOPS", outcome: "MISSING" },
        ],
      },
    });
    expect(body.previousRun).toMatchObject({ overallGrade: "C", coverage: { complete: true } });
  });

  it("reads the newest result of a domain", async () => {
    const newer = new Date("2026-12-02T10:00:00.000Z");
    const body = await compare(
      run("run-current", [
        audited("SECURITY", ["SQL built from input"], { gradeRefined: "F", scoreRefined: 40 }),
        audited("SECURITY", [], { id: "result-SECURITY-2", createdAt: newer, gradeRefined: "A", scoreRefined: 95 }),
        audited("DEVOPS", ["Container runs as root"]),
        audited("TESTING", ["No test for the login"]),
      ]),
      previousComplete()
    );

    expect(body.gradeChanges).toHaveLength(3);
    expect(row(body, "SECURITY")).toMatchObject({ currentGrade: "A", currentScore: 95 });
    expect(titles(body.resolvedFindings)).toEqual(["SQL built from input"]);
  });

  // Control: this passed before the coverage rule and must keep passing.
  it("compares two complete runs as before", async () => {
    const body = await compare(
      run("run-current", [
        audited("SECURITY", ["Open redirect"]),
        audited("DEVOPS", ["Container runs as root"]),
        audited("TESTING", []),
      ]),
      previousComplete()
    );

    expect(titles(body.newFindings)).toEqual(["Open redirect"]);
    expect(titles(body.resolvedFindings)).toEqual(["SQL built from input", "No test for the login"]);
    expect(body.currentRun.overallGrade).toBe("C");
    expect(body.previousRun.overallGrade).toBe("C");
  });
});

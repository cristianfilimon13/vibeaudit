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

type Lineage = "NEW" | "CARRIED_OVER" | "RESOLVED";

function finding(id: string, title: string, lineageStatus: Lineage, status = "OPEN") {
  return { id, severity: "HIGH", title, status, lineageStatus };
}

// Current run, reconciled against `run-previous`. After reconcile, every visible
// row lives here: a genuinely NEW finding, a CARRIED_OVER one whose wording
// changed since the previous run, and a RESOLVED copy-forward.
function currentRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-current",
    projectId: "project-1",
    status: "COMPLETED",
    previousRunId: "run-previous",
    reconciledAt: new Date("2026-05-23T01:00:00.000Z"),
    comparisonSummary: { newCount: 1, carriedCount: 1, resolvedCount: 1 },
    overallGrade: "C",
    overallGradeRefined: "B",
    gradingModel: "ceiling_v1",
    completedAt: new Date("2026-05-23T00:00:00.000Z"),
    refinementRun: { status: "COMPLETED" },
    results: [
      {
        auditPrompt: { domain: "SECURITY" },
        grade: "D",
        gradeRefined: "B",
        score: 61,
        scoreRefined: 84,
        findings: [
          finding("f-new", "Brand new issue", "NEW"),
          finding("f-carried", "Reworded SQL injection v2", "CARRIED_OVER"),
          finding("f-resolved", "Old fixed bug", "RESOLVED", "FIXED"),
        ],
      },
    ],
    ...overrides,
  };
}

// Previous run still carries the OLD wording of the reworded finding. The legacy
// title-diff would surface "v1" as resolved and "v2" as new — the double-count
// bug lineage fixes.
function previousRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-previous",
    projectId: "project-1",
    status: "COMPLETED",
    previousRunId: null,
    reconciledAt: null,
    comparisonSummary: null,
    overallGrade: "D",
    overallGradeRefined: "C",
    gradingModel: "ceiling_v1",
    completedAt: new Date("2026-05-22T00:00:00.000Z"),
    refinementRun: { status: "COMPLETED" },
    results: [
      {
        auditPrompt: { domain: "SECURITY" },
        grade: "D",
        gradeRefined: "C",
        score: 50,
        scoreRefined: 70,
        findings: [finding("p-carried", "Reworded SQL injection v1", "CARRIED_OVER")],
      },
    ],
    ...overrides,
  };
}

function call(currentId = "run-current", previousId = "run-previous") {
  return GET(
    new NextRequest(`http://localhost/api/runs/${currentId}/compare/${previousId}`),
    { params: Promise.resolve({ id: currentId, previousId }) },
  );
}

describe("GET compare — lineage classification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  });

  it("derives new/resolved from lineageStatus and counts a reworded finding once", async () => {
    mockAuditRunFindFirst
      .mockResolvedValueOnce(currentRun())
      .mockResolvedValueOnce(previousRun());

    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.classification).toBe("lineage");

    // Only the NEW-lineage finding is new — the reworded (CARRIED_OVER) one is not.
    expect(body.newFindings.map((f: { id: string }) => f.id)).toEqual(["f-new"]);
    // Only the RESOLVED-lineage copy-forward is resolved — NOT the previous run's
    // old wording of the carried finding.
    expect(body.resolvedFindings.map((f: { id: string }) => f.id)).toEqual([
      "f-resolved",
    ]);

    // The reworded finding appears exactly once across both lists (here: zero —
    // it is carried over, neither new nor resolved). The legacy title-diff would
    // have placed "v2" in new AND "v1" in resolved.
    const allTitles = [...body.newFindings, ...body.resolvedFindings].map(
      (f: { title: string }) => f.title,
    );
    expect(allTitles).not.toContain("Reworded SQL injection v2");
    expect(allTitles).not.toContain("Reworded SQL injection v1");

    expect(body.summary).toMatchObject({
      newCount: 1,
      resolvedCount: 1,
      carriedCount: 1,
    });
  });

  it("falls back to labeled legacy diff when compared against a non-lineage-parent run", async () => {
    // Current run's lineage parent is "run-previous", but we compare against a
    // different run → lineage is invalid for this pair → legacy title-diff.
    mockAuditRunFindFirst
      .mockResolvedValueOnce(currentRun({ previousRunId: "some-other-run" }))
      .mockResolvedValueOnce(previousRun());

    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.classification).toBe("legacy");
    expect(body.summary.carriedCount).toBeNull();
    // Legacy title-diff: every current finding has a title absent from previous.
    expect(body.newFindings).toHaveLength(3);
    expect(body.resolvedFindings).toHaveLength(1);
  });

  it("falls back to legacy when reconcile has not run (reconciledAt null)", async () => {
    mockAuditRunFindFirst
      .mockResolvedValueOnce(currentRun({ reconciledAt: null }))
      .mockResolvedValueOnce(previousRun());

    const res = await call();
    const body = await res.json();
    expect(body.classification).toBe("legacy");
  });

  it("keeps the visibleInReport filter on the findings select (suppressed never reach the route)", async () => {
    mockAuditRunFindFirst
      .mockResolvedValueOnce(currentRun())
      .mockResolvedValueOnce(previousRun());

    await call();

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
      }),
    );
  });
});

describe("GET compare — lineage on a domain whose audit did not finish", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  });

  // The re-check read the code on its own, so its verdict does not depend on the
  // audit of the domain.
  it("keeps a re-checked RESOLVED finding, and the domain has no grade", async () => {
    mockAuditRunFindFirst
      .mockResolvedValueOnce(
        currentRun({
          phasePlan: [["SECURITY", "DEVOPS"]],
          results: [
            {
              ...currentRun().results[0],
              grade: null,
              findingsCompleteAt: null,
              findings: [finding("f-resolved", "Old fixed bug", "RESOLVED", "FIXED")],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(previousRun());

    const body = await (await call()).json();

    expect(body.classification).toBe("lineage");
    expect(body.resolvedFindings.map((f: { id: string }) => f.id)).toEqual(["f-resolved"]);
    expect(body.summary.resolvedCount).toBe(1);
    expect(body.currentRun.overallGrade).toBeNull();
    expect(body.gradeChanges[0]).toMatchObject({
      domain: "SECURITY",
      currentOutcome: "FAILED",
      previousOutcome: "EVALUATED",
      currentGrade: null,
      currentScore: null,
      previousGrade: "C",
    });
  });

  it("does not count the findings of a domain without a result as resolved", async () => {
    const previous = previousRun();
    mockAuditRunFindFirst
      .mockResolvedValueOnce(currentRun({ phasePlan: [["SECURITY", "DEVOPS"]] }))
      .mockResolvedValueOnce({
        ...previous,
        results: [
          ...previous.results,
          {
            auditPrompt: { domain: "DEVOPS" },
            grade: "D",
            gradeRefined: null,
            score: 62,
            scoreRefined: null,
            findings: [finding("p-devops", "Container runs as root", "NEW")],
          },
        ],
      });

    const body = await (await call()).json();

    expect(body.resolvedFindings.map((f: { id: string }) => f.id)).toEqual(["f-resolved"]);
    expect(
      body.gradeChanges.find((change: { domain: string }) => change.domain === "DEVOPS"),
    ).toMatchObject({ currentOutcome: "MISSING", previousOutcome: "EVALUATED", currentGrade: null });
  });
});

describe("GET compare — auth & ownership guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  });

  it("returns 401 when unauthenticated (AUTH-001)", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(401);
    // No run query runs before the auth gate.
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });

  it("returns 404 when the current run is not owned/found (AUTH-002 / TENANT)", async () => {
    // The query is scoped to userId, so another user's run resolves to null.
    mockAuditRunFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(previousRun());
    const res = await call();
    expect(res.status).toBe(404);
  });

  it("returns 404 when the previous run is not owned/found", async () => {
    mockAuditRunFindFirst
      .mockResolvedValueOnce(currentRun())
      .mockResolvedValueOnce(null);
    const res = await call();
    expect(res.status).toBe(404);
  });

  it("returns 400 when the two runs belong to different projects", async () => {
    mockAuditRunFindFirst
      .mockResolvedValueOnce(currentRun({ projectId: "project-1" }))
      .mockResolvedValueOnce(previousRun({ projectId: "project-2" }));
    const res = await call();
    expect(res.status).toBe(400);
  });

  // An active run has no answer yet for some domains: an absent finding is not a change.
  it.each(["RUNNING", "CANCELED", "FAILED"])("returns 400 when one of the runs is %s", async (status) => {
    for (const [current, previous] of [
      [currentRun({ status }), previousRun()],
      [currentRun(), previousRun({ status })],
    ]) {
      mockAuditRunFindFirst.mockResolvedValueOnce(current).mockResolvedValueOnce(previous);
      const res = await call();
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Both runs must be completed" });
    }
  });

  it("scopes both run queries to the session userId (TENANT-001)", async () => {
    mockAuditRunFindFirst
      .mockResolvedValueOnce(currentRun())
      .mockResolvedValueOnce(previousRun());

    await call();

    for (const callArgs of mockAuditRunFindFirst.mock.calls) {
      expect(callArgs[0]).toMatchObject({
        where: expect.objectContaining({
          project: expect.objectContaining({ userId: "user-1", deletedAt: null }),
          deletedAt: null,
        }),
      });
    }
  });
});

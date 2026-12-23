// @vitest-environment node
/**
 * "Cannot evaluate" never raises the grade: a CANNOT_EVALUATE
 * check keeps the previous run's FAIL, looked up per project (not through
 * previousRunId).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findFirst: vi.fn(), findMany: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: { findFirst: mocks.findFirst },
    checkResult: { findMany: mocks.findMany },
  },
}));

import { carryForward, loadPreviousFails, readEvidence } from "@/lib/checklist/run/carry-forward";

const FAIL_ENTRY = {
  elementKey: "e1",
  filePath: "src/a.ts",
  lineNumber: 3,
  snippet: "eval(x)",
  verdict: "FAIL",
  exempt: true,
  acceptedRiskId: "ar-old",
  judgeReason: "no guard",
};

const PROJECT = {
  id: "p1",
  repoType: "github_app",
  repoPath: "https://github.com/acme/widgets",
  branch: "main",
};

beforeEach(() => {
  mocks.findFirst.mockReset();
  mocks.findMany.mockReset();
});

describe("loadPreviousFails", () => {
  it("reads the FAILs of the project's last COMPLETED run that had a checklist run", async () => {
    mocks.findFirst.mockResolvedValue({ id: "run-prev", checklistRun: { id: "cr-prev" } });
    mocks.findMany.mockResolvedValue([
      { evidence: [FAIL_ENTRY, { ...FAIL_ENTRY, elementKey: "e2", verdict: "PASS" }], item: { checkKey: "SEC-1" } },
      { evidence: [], item: { checkKey: "SEC-2" } },
    ]);

    const index = await loadPreviousFails({
      project: PROJECT,
      auditRunId: "run-now",
      branch: "main",
    });

    expect(mocks.findFirst.mock.calls[0][0].where).toEqual({
      projectId: "p1",
      id: { not: "run-now" },
      status: "COMPLETED",
      deletedAt: null,
      checklistRun: { isNot: null },
      OR: [{ branch: "main" }, { branch: null }],
    });
    expect(mocks.findMany.mock.calls[0][0]).toMatchObject({
      where: { checklistRunId: "cr-prev", status: "FAIL" },
      take: expect.any(Number),
    });
    expect(index.get("SEC-1")).toEqual({ auditRunId: "run-prev", elements: [FAIL_ENTRY] });
    expect(index.has("SEC-2")).toBe(false);
  });

  // A FAIL on another branch says nothing about this code.
  it("reads only runs of the same branch", async () => {
    mocks.findFirst.mockResolvedValue(null);

    await loadPreviousFails({ project: PROJECT, auditRunId: "run-now", branch: "feature/x" });

    const { where } = mocks.findFirst.mock.calls[0][0];
    expect(where.branch).toBe("feature/x");
    expect(where.OR).toBeUndefined();
  });

  it("reads every run of a plain folder: it has no branches", async () => {
    mocks.findFirst.mockResolvedValue(null);

    await loadPreviousFails({
      project: { ...PROJECT, repoType: "filesystem", repoPath: "/nonexistent/plain-folder" },
      auditRunId: "run-now",
      branch: "main",
    });

    const { where } = mocks.findFirst.mock.calls[0][0];
    expect(where.branch).toBeUndefined();
    expect(where.OR).toBeUndefined();
  });

  it("is empty without a previous checklist run", async () => {
    mocks.findFirst.mockResolvedValue(null);
    const index = await loadPreviousFails({
      project: PROJECT,
      auditRunId: "run-now",
      branch: "main",
    });
    expect(index.size).toBe(0);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});

describe("carryForward", () => {
  const index = new Map([["SEC-1", { auditRunId: "run-prev", elements: [readEvidence([FAIL_ENTRY])[0]] }]]);

  it("carries the previous FAIL only for a CANNOT_EVALUATE check", () => {
    expect(carryForward("SEC-1", "PASS", index)).toBeNull();
    expect(carryForward("SEC-1", "FAIL", index)).toBeNull();
    expect(carryForward("SEC-2", "CANNOT_EVALUATE", index)).toBeNull();

    const carried = carryForward("SEC-1", "CANNOT_EVALUATE", index);
    expect(carried?.auditRunId).toBe("run-prev");
    // Exemption flags are recomputed on this run, never inherited.
    expect(carried?.elements).toEqual([
      {
        elementKey: "e1",
        filePath: "src/a.ts",
        lineNumber: 3,
        snippet: "eval(x)",
        verdict: "FAIL",
        exempt: false,
        judgeReason: "no guard",
      },
    ]);
  });
});

describe("readEvidence", () => {
  it("drops malformed entries", () => {
    expect(readEvidence(null)).toEqual([]);
    expect(readEvidence([{ elementKey: "x" }, FAIL_ENTRY])).toHaveLength(1);
  });
});

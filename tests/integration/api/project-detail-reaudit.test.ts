import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockPromptConfigFindMany = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
    },
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      // The baselines of the other branches.
      findMany: async () => [],
    },
    projectPromptConfig: {
      findMany: (...args: unknown[]) => mockPromptConfigFindMany(...args),
    },
    finding: {
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
    },
    apiUsage: {
      aggregate: (...args: unknown[]) => mockApiUsageAggregate(...args),
    },
  },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ GITHUB_APP_SLUG: null }),
}));

vi.mock("@/lib/usage/enforce", () => ({
  computeEffectiveCap: () => null,
  estimateJobCost: () => 0,
  getCurrentCycleStart: () => new Date("2026-06-01T00:00:00.000Z"),
}));

// latestScores/missingDomains are data-driven off the active
// AuditPrompt set (not Object.values(AuditDomain)) — these tests only assert
// on the SECURITY entry that comes from the run's own results, so an empty
// active set keeps the "missing domain" filler rows out of the way.
vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: vi.fn().mockResolvedValue([]),
  getActiveDomainCount: vi.fn().mockResolvedValue(16),
}));

const mockReadAuditOneLock = vi.hoisted(() => vi.fn());
const mockDismissAuditOneFailure = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLock: (...args: unknown[]) => mockReadAuditOneLock(...args),
  dismissAuditOneFailure: (...args: unknown[]) => mockDismissAuditOneFailure(...args),
}));

vi.mock("@/lib/audit/backend", () => ({
  getAuditBackendStatus: vi.fn().mockResolvedValue({ engine: "claude_sdk" }),
}));

// A GitHub App project: GET reads whether its owner has a GitHub account
// linked. These tests are not about that state.
vi.mock("@/lib/github/user-token", () => ({
  getGithubAccountState: vi.fn().mockResolvedValue("linked"),
}));

import { GET } from "@/app/api/projects/[id]/route";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://example.test/api/projects/p1", {
    method: "GET",
    headers: { host: "localhost" },
  });

function latestCompletedRun() {
  return {
    id: "run-1",
    overallCleanupEffort: "M",
    results: [
      {
        id: "res-1",
        score: 80,
        grade: "E",
        scoreRefined: null,
        gradeRefined: "E",
        cleanupEffort: "M",
        summary: null,
        auditPrompt: { domain: "SECURITY" },
        _count: { findings: 3 },
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({
    user: { id: "user-1", role: "USER", isSuperAdmin: false },
  });
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    userId: "user-1",
    repoType: "github_app",
    repoPath: "https://github.com/acme/widgets",
    branch: "main",
    githubRepoId: null,
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
    auditRuns: [],
    _count: { auditRuns: 1 },
  });
  mockAuditRunFindFirst.mockImplementation(async () => latestCompletedRun());
  mockPromptConfigFindMany.mockResolvedValue([]);
  mockFindingGroupBy.mockResolvedValue([]);
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: 0 } });
  mockReadAuditOneLock.mockResolvedValue({ status: "idle" });
});

// A single-domain re-audit runs on the completed run, so the run stays
// COMPLETED. The project page learns about it from this field: it polls while
// the field is set and shows a "Re-auditing…" badge on that domain.
describe("GET /api/projects/[id] — single-domain re-audit", () => {
  it("names the domain under re-audit", async () => {
    mockReadAuditOneLock.mockResolvedValue({ status: "auditing", domain: "SECURITY", elapsed: 42 });

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mockReadAuditOneLock).toHaveBeenCalledWith("p1");
    expect(body.reauditingDomain).toBe("SECURITY");
  });

  it("returns null when no domain re-audits", async () => {
    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(body.reauditingDomain).toBeNull();
  });

  // The domain page reports a failed re-audit until the user dismisses it.
  // This read must leave the failure for it.
  it("returns null for a failed re-audit and leaves its error in the lock", async () => {
    mockReadAuditOneLock.mockResolvedValue({ status: "failed", domain: "SECURITY", error: "timed out" });

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(body.reauditingDomain).toBeNull();
    expect(mockDismissAuditOneFailure).not.toHaveBeenCalled();
  });

  // The re-audit can finish while the route loads the report. The report then
  // holds the old result, so the response must still name the domain: the page
  // polls once more and loads the new result.
  it("keeps the page polling when the re-audit ends while the report loads", async () => {
    let lock: unknown = { status: "auditing", domain: "SECURITY", elapsed: 42 };
    mockReadAuditOneLock.mockImplementation(async () => lock);
    mockAuditRunFindFirst.mockImplementation(async () => {
      const report = latestCompletedRun();
      lock = { status: "idle" };
      return report;
    });

    const body = await (await GET(makeReq(), makeCtx("p1"))).json();

    expect(body.reauditingDomain).toBe("SECURITY");
  });

  it("does not read the lock of a project the user does not own", async () => {
    mockProjectFindFirst.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(404);
    expect(mockReadAuditOneLock).not.toHaveBeenCalled();
  });
});

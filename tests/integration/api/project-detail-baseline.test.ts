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
const mockAuditRunFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: { findFirst: mockProjectFindFirst },
    auditRun: { findFirst: mockAuditRunFindFirst, findMany: mockAuditRunFindMany },
    projectPromptConfig: { findMany: async () => [] },
    finding: { groupBy: async () => [] },
    apiUsage: { aggregate: async () => ({ _sum: { costUsd: 0 } }) },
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

vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: vi.fn().mockResolvedValue([]),
  getActiveDomainCount: vi.fn().mockResolvedValue(16),
}));

vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLock: vi.fn().mockResolvedValue({ status: "idle" }),
}));

vi.mock("@/lib/audit/backend", () => ({
  getAuditBackendStatus: vi.fn().mockResolvedValue({ engine: "claude_cli" }),
}));

// A GitHub App project: GET reads whether its owner has a GitHub account
// linked. These tests are not about that state.
vi.mock("@/lib/github/user-token", () => ({
  getGithubAccountState: vi.fn().mockResolvedValue("linked"),
}));

import { GET } from "@/app/api/projects/[id]/route";
import { findComparativeBaseline } from "@/lib/audit/run-baseline";

interface CompletedRun {
  id: string;
  branch: string | null;
  offMain?: boolean;
}

interface Where {
  branch?: string | { not: string };
  offMain?: boolean;
  OR?: Array<{ branch: string | null }>;
}

function matches(where: Where, run: CompletedRun): boolean {
  if (where.offMain !== undefined && where.offMain !== Boolean(run.offMain)) return false;
  if (where.OR) return where.OR.some((condition) => condition.branch === run.branch);
  if (where.branch === undefined) return true;
  if (typeof where.branch === "string") return where.branch === run.branch;
  // SQL: a null branch is neither equal nor unequal.
  return run.branch !== null && run.branch !== where.branch.not;
}

// The project's COMPLETED runs, latest first.
function withCompletedRuns(runs: CompletedRun[]) {
  mockAuditRunFindFirst.mockImplementation(async ({ where }: { where: Where }) => {
    const match = runs.find((run) => matches(where, run));
    return match ? { id: match.id, overallCleanupEffort: null, results: [] } : null;
  });
  mockAuditRunFindMany.mockImplementation(async ({ where }: { where: Where }) => {
    const seen = new Set<string | null>();
    return runs.filter((run) => {
      if (!matches(where, run) || seen.has(run.branch)) return false;
      seen.add(run.branch);
      return true;
    });
  });
}

async function getProject() {
  const res = await GET(new NextRequest("http://localhost/api/projects/p1"), {
    params: Promise.resolve({ id: "p1" }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

const PROJECT = {
  id: "p1",
  userId: "user-1",
  repoType: "github_app",
  repoPath: "https://github.com/acme/widgets",
  branch: "main",
  githubRepoId: null,
  createdAt: new Date("2026-06-01T00:00:00.000Z"),
  auditRuns: [],
  _count: { auditRuns: 0 },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({
    user: { id: "user-1", role: "USER", isSuperAdmin: false },
  });
  mockProjectFindFirst.mockResolvedValue(PROJECT);
});

// "Track changes since run #N" on the project page names this run.
describe("GET /api/projects/[id] — the run a comparative run links", () => {
  it("is the latest run on the project's branch, not the latest run", async () => {
    withCompletedRuns([
      { id: "feature-run", branch: "feature/x", offMain: true },
      { id: "main-run", branch: "main" },
    ]);

    expect(await getProject()).toMatchObject({
      latestCompletedRunId: "main-run",
      comparativeBaselineRunId: "main-run",
    });
  });

  // A change of the main branch does not rewrite the runs of the old one.
  it("is null after a change of the main branch, and the headline stays", async () => {
    withCompletedRuns([{ id: "old-main-run", branch: "develop", offMain: false }]);

    expect(await getProject()).toMatchObject({
      latestCompletedRunId: "old-main-run",
      comparativeBaselineRunId: null,
    });
  });

  it("can be a run with no stored branch", async () => {
    withCompletedRuns([{ id: "old-run", branch: null }]);

    expect((await getProject()).comparativeBaselineRunId).toBe("old-run");
  });

  it("is null when the branch has no completed run", async () => {
    withCompletedRuns([{ id: "feature-run", branch: "feature/x", offMain: true }]);

    expect(await getProject()).toMatchObject({
      latestCompletedRunId: null,
      comparativeBaselineRunId: null,
    });
  });

  it("is null when the project has no completed run", async () => {
    withCompletedRuns([]);

    expect(await getProject()).toMatchObject({
      latestCompletedRunId: null,
      comparativeBaselineRunId: null,
      branchBaselines: [],
    });
  });
});

// The strip names the baseline of the branch the user picks.
describe("GET /api/projects/[id] — the baselines of the other branches", () => {
  it("are the latest run on each branch, without the main branch", async () => {
    withCompletedRuns([
      { id: "auth-2", branch: "fix/auth", offMain: true },
      { id: "main-run", branch: "main" },
      { id: "auth-1", branch: "fix/auth", offMain: true },
      { id: "ui-1", branch: "fix/ui", offMain: true },
      { id: "old-run", branch: null },
    ]);

    expect((await getProject()).branchBaselines).toEqual([
      { branch: "fix/auth", runId: "auth-2" },
      { branch: "fix/ui", runId: "ui-1" },
    ]);
  });

  it("are the runs that the launch links", async () => {
    withCompletedRuns([
      { id: "auth-2", branch: "fix/auth", offMain: true },
      { id: "auth-1", branch: "fix/auth", offMain: true },
      { id: "ui-1", branch: "fix/ui", offMain: true },
    ]);

    const { branchBaselines } = (await getProject()) as {
      branchBaselines: { branch: string; runId: string }[];
    };

    expect(branchBaselines).toHaveLength(2);
    for (const { branch, runId } of branchBaselines) {
      expect((await findComparativeBaseline(PROJECT, branch))?.id).toBe(runId);
    }
  });

  it("are empty for a plain folder, which shows no picker", async () => {
    mockProjectFindFirst.mockResolvedValue({
      ...PROJECT,
      repoType: "filesystem",
      repoPath: "/nonexistent/plain-folder",
    });
    withCompletedRuns([{ id: "folder-run", branch: "old-main" }]);

    expect(await getProject()).toMatchObject({ hasBranches: false, branchBaselines: [] });
  });

  it("a GitHub project shows the picker", async () => {
    withCompletedRuns([]);

    expect((await getProject()).hasBranches).toBe(true);
  });
});

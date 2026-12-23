import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// GET /api/projects/[id] builds latestScores/missingDomains from
// getActiveDomains()/getActiveDomainCount() — never from
// Object.values(AuditDomain). The active set is the DB truth: an inactive
// prompt must not show up as a phantom null row.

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

vi.mock("@/lib/audit/backend", () => ({
  getAuditBackendStatus: vi.fn().mockResolvedValue({ engine: "claude_sdk" }),
}));

// A GitHub App project: GET reads whether its owner has a GitHub account
// linked. These tests are not about that state.
vi.mock("@/lib/github/user-token", () => ({
  getGithubAccountState: vi.fn().mockResolvedValue("linked"),
}));

// This is the module under test's only DB choke point for "which domains are
// active today". Each test controls it directly
// instead of going through a real AuditPrompt table.
const mockGetActiveDomains = vi.hoisted(() => vi.fn());
const mockGetActiveDomainCount = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: (...args: unknown[]) => mockGetActiveDomains(...args),
  getActiveDomainCount: (...args: unknown[]) => mockGetActiveDomainCount(...args),
}));

import { GET } from "@/app/api/projects/[id]/route";
import { estimateJobCost } from "@/lib/usage/enforce";

const LEGACY_16 = [
  "SECURITY",
  "ARCHITECTURE",
  "PERFORMANCE",
  "TESTING",
  "BUSINESS_RULES",
  "DEPENDENCIES",
  "DEVOPS",
  "CODE_QUALITY",
  "API_DOCUMENTATION",
  "ACCESSIBILITY",
  "ERROR_HANDLING",
  "DATA_MANAGEMENT",
  "SCALABILITY",
  "INTEGRATIONS",
  "LOGGING",
  "SYSTEM_GUIDE",
] as const;

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = () =>
  new NextRequest("http://example.test/api/projects/p1", {
    method: "GET",
    headers: { host: "localhost" },
  });

function makeRunWithDomains(domains: readonly string[]) {
  return {
    id: "run-1",
    overallCleanupEffort: "M",
    results: domains.map((domain, i) => ({
      id: `res-${i + 1}`,
      summary: `${domain} summary`,
      auditPrompt: { domain },
    })),
  };
}

const baseProject = {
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
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({
    user: { id: "user-1", role: "USER", isSuperAdmin: false },
  });
  mockProjectFindFirst.mockResolvedValue(baseProject);
  mockPromptConfigFindMany.mockResolvedValue([]);
  mockFindingGroupBy.mockResolvedValue([]); // no active findings -> clean "A" per domain
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: 0 } });
  mockGetActiveDomainCount.mockResolvedValue(16);
});

describe("GET /api/projects/[id] — active-domain scores", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(401);
    expect(mockGetActiveDomains).not.toHaveBeenCalled();
  });

  it("never iterates the full AuditDomain enum (grep guard on the route source)", () => {
    const routePath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../../src/app/api/projects/[id]/route.ts"
    );
    const source = readFileSync(routePath, "utf8");

    expect(source).not.toMatch(/Object\.values\(AuditDomain\)/);
  });

  it("last run on 14 of the 16 active domains: the 2 unaudited active domains are appended with null score", async () => {
    const auditedFourteen = LEGACY_16.slice(0, 14);
    const missingTwo = LEGACY_16.slice(14);
    mockAuditRunFindFirst.mockResolvedValue(makeRunWithDomains(auditedFourteen));
    mockGetActiveDomains.mockResolvedValue([...LEGACY_16]);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    const domains = body.latestScores.map((s: { domain: string }) => s.domain);
    expect(domains).toHaveLength(16);
    expect(new Set(domains)).toEqual(new Set(LEGACY_16));

    const byDomain = new Map(
      body.latestScores.map((s: { domain: string }) => [s.domain, s])
    );
    for (const domain of auditedFourteen) {
      expect((byDomain.get(domain) as { grade: string | null }).grade).not.toBeNull();
    }
    for (const domain of missingTwo) {
      const row = byDomain.get(domain) as { score: number | null; grade: string | null };
      expect(row.score).toBeNull();
      expect(row.grade).toBeNull();
    }
  });

  it("fully-audited run on the 16 domains: exactly 16 scores, nothing missing", async () => {
    mockAuditRunFindFirst.mockResolvedValue(makeRunWithDomains(LEGACY_16));
    mockGetActiveDomains.mockResolvedValue([...LEGACY_16]);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.latestScores).toHaveLength(16);
    for (const score of body.latestScores) {
      expect(score.grade).not.toBeNull();
    }
  });

  it("a domain deactivated after the run keeps its real score and adds no null row", async () => {
    const activeFifteen = LEGACY_16.filter((d) => d !== "SYSTEM_GUIDE");
    mockAuditRunFindFirst.mockResolvedValue(makeRunWithDomains(LEGACY_16));
    mockGetActiveDomains.mockResolvedValue(activeFifteen);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    const domains = body.latestScores.map((s: { domain: string }) => s.domain);
    expect(domains).toHaveLength(16);
    expect(new Set(domains)).toEqual(new Set(LEGACY_16));
    for (const score of body.latestScores) {
      expect(score.grade).not.toBeNull();
    }
  });

  it("no run at all: latestScores falls back to the active set, every row null", async () => {
    const activeFifteen = LEGACY_16.filter((d) => d !== "SYSTEM_GUIDE");
    mockAuditRunFindFirst.mockResolvedValue(null);
    mockGetActiveDomains.mockResolvedValue(activeFifteen);

    const res = await GET(makeReq(), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    const domains = body.latestScores.map((s: { domain: string }) => s.domain);
    expect(new Set(domains)).toEqual(new Set(activeFifteen));
    expect(domains).not.toContain("SYSTEM_GUIDE");
    for (const score of body.latestScores) {
      expect(score.score).toBeNull();
      expect(score.grade).toBeNull();
    }
  });

  it("estimatedFullRunCost scales with the live active-domain count, not the fixed DEFAULT_AUDIT_DOMAIN_COUNT", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    mockGetActiveDomains.mockResolvedValue(LEGACY_16.slice(0, 15));
    mockGetActiveDomainCount.mockResolvedValue(15);
    const res15 = await GET(makeReq(), makeCtx("p1"));
    const body15 = await res15.json();

    mockGetActiveDomains.mockResolvedValue([...LEGACY_16]);
    mockGetActiveDomainCount.mockResolvedValue(16);
    const res16 = await GET(makeReq(), makeCtx("p1"));
    const body16 = await res16.json();

    const expected15 = Number(
      estimateJobCost("AUDIT_FULL", { domainCount: 15 }).toFixed(4)
    );
    const expected16 = Number(
      estimateJobCost("AUDIT_FULL", { domainCount: 16 }).toFixed(4)
    );

    expect(body15.budget.estimatedFullRunCost).toBe(expected15);
    expect(body16.budget.estimatedFullRunCost).toBe(expected16);
    expect(body15.budget.estimatedFullRunCost).toBeLessThan(
      body16.budget.estimatedFullRunCost
    );
  });
});

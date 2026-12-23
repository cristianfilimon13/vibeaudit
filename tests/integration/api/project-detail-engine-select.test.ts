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
    apiUsage: {
      aggregate: (...args: unknown[]) => mockApiUsageAggregate(...args),
    },
  },
}));

const envState = vi.hoisted(() => ({ GITHUB_APP_SLUG: null as string | null }));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ GITHUB_APP_SLUG: envState.GITHUB_APP_SLUG }),
}));

vi.mock("@/lib/usage/enforce", () => ({
  computeEffectiveCap: () => null,
  estimateJobCost: () => 0,
  getCurrentCycleStart: () => new Date("2026-06-01T00:00:00.000Z"),
}));

// GET sources its domain set from getActiveDomains()/
// getActiveDomainCount() instead of Object.values(AuditDomain) — these tests
// don't assert on latestScores, so a plain empty/zero stub is enough.
vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: vi.fn().mockResolvedValue([]),
  getActiveDomainCount: vi.fn().mockResolvedValue(13),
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
const makeReq = (host = "localhost") =>
  new NextRequest("http://example.test/api/projects/p1", {
    method: "GET",
    headers: { host },
  });

describe("project detail engine-select privilege", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envState.GITHUB_APP_SLUG = null;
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
      _count: { auditRuns: 0 },
    });
    mockAuditRunFindFirst.mockResolvedValue(null);
    mockPromptConfigFindMany.mockResolvedValue([]);
    mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: 0 } });
  });

  it("returns 401 for unauthenticated requests", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(401);
  });

  it("denies engine selection to a non-superadmin even from a localhost host header", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", role: "USER", isSuperAdmin: false },
    });

    const res = await GET(makeReq("localhost"), makeCtx("p1"));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      isSuperAdmin: false,
      allowEngineSelect: false,
    });
  });

  it("grants engine selection to a super-admin regardless of host header", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", role: "ADMIN", isSuperAdmin: true },
    });

    const res = await GET(makeReq("app.example.test"), makeCtx("p1"));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      isSuperAdmin: true,
      allowEngineSelect: true,
    });
  });

  // The prompts page is admin-only, so the project page shows
  // "Configure prompts" only when the server says the session may open it.
  it("returns canConfigurePrompts: false for a USER", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", role: "USER", isSuperAdmin: false },
    });

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { canConfigurePrompts?: unknown };
    expect(body.canConfigurePrompts).toBe(false);
  });

  it("returns canConfigurePrompts: true for an ADMIN", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", role: "ADMIN", isSuperAdmin: false },
    });

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { canConfigurePrompts?: unknown };
    expect(body.canConfigurePrompts).toBe(true);
  });

  it("selects run slug for slug-based links", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", role: "USER", isSuperAdmin: false },
    });

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    const findFirstArg = mockProjectFindFirst.mock.calls[0][0] as {
      include: { auditRuns: { select: Record<string, boolean> } };
    };
    expect(findFirstArg.include.auditRuns.select.slug).toBe(true);
    expect(findFirstArg.include.auditRuns.select.engineModel).toBe(true);
  });

  // validateEnv() reads GITHUB_APP_* all-or-nothing on trimmed values, so a
  // slug of only spaces passes as "App off". The client must get no slug then:
  // a slug is what turns on the App option and its install link.
  it("returns no GitHub App slug while GITHUB_APP_SLUG is blank", async () => {
    envState.GITHUB_APP_SLUG = "   ";
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", role: "USER", isSuperAdmin: false },
    });

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { githubAppSlug?: unknown };
    expect(body.githubAppSlug).toBeNull();
  });

  it("returns the GitHub App slug while the App is on", async () => {
    envState.GITHUB_APP_SLUG = "vibeaudit-test";
    mockGetAuthSession.mockResolvedValue({
      user: { id: "user-1", role: "USER", isSuperAdmin: false },
    });

    const res = await GET(makeReq(), makeCtx("p1"));

    const body = (await res.json()) as { githubAppSlug?: unknown };
    expect(body.githubAppSlug).toBe("vibeaudit-test");
  });
});

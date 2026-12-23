import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";

// Lazy prompt generation keyed on coverage. A project
// needs prompt generation when at least one `active: true` AuditPrompt has no
// project config carrying `userContent` or `adaptedContent`. Covers:
//   1. projectNeedsPromptGeneration (src/lib/audit/prompt-generator.ts) on
//      complete, partial and empty coverage.
//   2. POST /api/projects/[id]/runs — derivePhase routes to PREPARING_PROMPTS
//      and enqueues prompt generation exactly when coverage is incomplete.
//   3. GET /api/projects/[id]/runs/estimate — the promptGenBulk component is
//      sized on the missing count, and omitted when coverage is complete.
// The coverage helpers are NOT mocked: these tests run the real rule against
// a controlled `auditPrompt.findMany` result.

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());
const mockAuditPromptFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // allocateRunNumber issues an atomic UPDATE … RETURNING via $queryRaw.
    $queryRaw: async () => [{ runNumber: 1 }],
    $transaction(write: (tx: unknown) => unknown) { return write(this); },
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
      findMany: async () => [],
      create: (...a: unknown[]) => mockAuditRunCreate(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
      updateMany: (...a: unknown[]) => mockAuditRunUpdateMany(...a),
    },
    apiUsage: { aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a) },
    finding: { count: (...a: unknown[]) => mockFindingCount(...a) },
    auditPrompt: { findMany: (...a: unknown[]) => mockAuditPromptFindMany(...a) },
  },
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockCloneQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockGraphIndexQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockPromptGenQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockComputeRunEstimate = vi.hoisted(() => vi.fn());
const mockReadAuditOneLock = vi.hoisted(() => vi.fn());
const mockEnforceUserRateLimit = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: mockQueueAdd }),
}));
vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: mockCloneQueueAdd }),
}));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: mockGraphIndexQueueAdd }),
}));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: mockPromptGenQueueAdd }),
}));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...a: unknown[]) => mockResolveAuditBackend(...a),
}));
vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: (...a: unknown[]) => mockComputeRunEstimate(...a),
}));
vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLock: (...a: unknown[]) => mockReadAuditOneLock(...a),
  readAuditOneLockStrict: (...a: unknown[]) => mockReadAuditOneLock(...a),
}));
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: (...a: unknown[]) => mockEnforceUserRateLimit(...a),
}));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
    RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: 10,
  }),
}));

import { projectNeedsPromptGeneration } from "@/lib/audit/prompt-generator";
import { DOMAIN_ORDER } from "@/lib/domain-labels";
import { POST } from "@/app/api/projects/[id]/runs/route";
import { GET as getEstimate } from "@/app/api/projects/[id]/runs/estimate/route";

const ALL_DOMAINS = DOMAIN_ORDER;
const session = { user: { id: "user-1" } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeRunsReq = (body: object) =>
  new NextRequest("http://localhost/api/projects/p1/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const makeEstimateReq = (engine?: string) =>
  new NextRequest(
    `http://localhost/api/projects/p1/runs/estimate${engine ? `?engine=${engine}` : ""}`
  );

/**
 * Shapes the `prisma.auditPrompt.findMany` result the way
 * projectNeedsPromptGeneration/countMissingPromptDomains query it: one row
 * per active domain, each carrying only this project's prompt configs.
 */
function activePromptRows(domains: readonly string[], covered: ReadonlySet<string>) {
  return domains.map((domain) => ({
    promptConfigs: covered.has(domain)
      ? [{ userContent: null, adaptedContent: `adapted content for ${domain}` }]
      : [],
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockReadAuditOneLock.mockResolvedValue({ status: "idle" });
  mockEnforceUserRateLimit.mockResolvedValue(null);
  mockAuditRunFindFirst.mockResolvedValue(null); // no active run
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "run-new",
    ...data,
  }));
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  // A cloned GitHub project: a filesystem run would always start at
  // PREPARING_CLONE (working copy) and never reach the prompt check.
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    repoType: "github_pat",
    repoPath: "https://github.com/me/repo.git",
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
    useByok: false,
  });
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(),
    monthlyUsdCap: new Prisma.Decimal("100.00"),
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
  mockFindingCount.mockResolvedValue(0);
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_cli",
    backend: "claude_cli",
    source: "auto",
  });
  mockComputeRunEstimate.mockResolvedValue({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  });
});

describe("projectNeedsPromptGeneration — coverage states", () => {
  it("true: no active domain has a project config yet", async () => {
    mockAuditPromptFindMany.mockResolvedValue(activePromptRows(ALL_DOMAINS, new Set()));

    await expect(projectNeedsPromptGeneration("p1")).resolves.toBe(true);
  });

  it("false: every active domain has a project config", async () => {
    mockAuditPromptFindMany.mockResolvedValue(
      activePromptRows(ALL_DOMAINS, new Set(ALL_DOMAINS))
    );

    await expect(projectNeedsPromptGeneration("p1")).resolves.toBe(false);
  });

  it("true: partial coverage — at least one active domain still missing a config", async () => {
    mockAuditPromptFindMany.mockResolvedValue(
      activePromptRows(ALL_DOMAINS, new Set(ALL_DOMAINS.slice(0, 5)))
    );

    await expect(projectNeedsPromptGeneration("p1")).resolves.toBe(true);
  });

  it("treats a config with neither userContent nor adaptedContent as not covered", async () => {
    mockAuditPromptFindMany.mockResolvedValue([
      { promptConfigs: [{ userContent: null, adaptedContent: null }] },
    ]);

    await expect(projectNeedsPromptGeneration("p1")).resolves.toBe(true);
  });

  it.each(["## Prompt", "## Audit Conduct Rules\n\nCheck session expiry."])("does not count a heading without any runnable checks as coverage (%#)", async (userContent) => {
    mockAuditPromptFindMany.mockResolvedValue([
      { domain: "SECURITY", promptConfigs: [{ userContent, adaptedContent: null }] },
    ]);
    await expect(projectNeedsPromptGeneration("p1")).resolves.toBe(true);
  });

  it("queries only active prompts, bounded by take", async () => {
    mockAuditPromptFindMany.mockResolvedValue([]);

    await projectNeedsPromptGeneration("p1");

    expect(mockAuditPromptFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { active: true }, take: 50 })
    );
  });
});

describe("POST /api/projects/[id]/runs — lazy prompt generation on missing coverage", () => {
  it("coverage incomplete → run created in PREPARING_PROMPTS and prompt generation enqueued", async () => {
    mockAuditPromptFindMany.mockResolvedValue(activePromptRows(ALL_DOMAINS, new Set()));

    const res = await POST(makeRunsReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PREPARING_PROMPTS" }),
      })
    );
    expect(mockPromptGenQueueAdd).toHaveBeenCalledWith(
      "generate-prompts",
      expect.objectContaining({ projectId: "p1", auditRunId: "run-new" })
    );
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("coverage complete → run created straight to PENDING", async () => {
    mockAuditPromptFindMany.mockResolvedValue(
      activePromptRows(ALL_DOMAINS, new Set(ALL_DOMAINS))
    );

    const res = await POST(makeRunsReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PENDING" }) })
    );
    expect(mockQueueAdd).toHaveBeenCalled();
    expect(mockPromptGenQueueAdd).not.toHaveBeenCalled();
  });
});

describe("GET /api/projects/[id]/runs/estimate — promptGenBulk component", () => {
  it("includes promptGenBulk sized on the missing domain count, not the full active set", async () => {
    // The estimate prices the deploy's engine; a CLI engine has no $ figure.
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_api",
      backend: "claude_api",
      source: "auto",
    });
    // 16 active, 3 covered → 13 missing.
    mockAuditPromptFindMany.mockResolvedValue(
      activePromptRows(ALL_DOMAINS, new Set(ALL_DOMAINS.slice(0, 3)))
    );

    const res = await getEstimate(makeEstimateReq(), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.promptGenBulk).toMatchObject({ missingDomainCount: ALL_DOMAINS.length - 3 });
    expect(body.promptGenBulk.usdEstimate).toBeGreaterThan(0);
  });

  it("omits promptGenBulk entirely when the project's coverage is complete", async () => {
    mockAuditPromptFindMany.mockResolvedValue(
      activePromptRows(ALL_DOMAINS, new Set(ALL_DOMAINS))
    );

    const res = await getEstimate(makeEstimateReq(), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.promptGenBulk).toBeUndefined();
  });

  it("nulls the promptGenBulk dollar estimate for CLI engines but still reports the missing count", async () => {
    mockAuditPromptFindMany.mockResolvedValue(activePromptRows(ALL_DOMAINS, new Set()));

    const res = await getEstimate(makeEstimateReq("codex_cli"), makeCtx("p1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.promptGenBulk).toEqual({
      missingDomainCount: ALL_DOMAINS.length,
      usdEstimate: null,
    });
    // The top-level $ fields follow the same CLI rule.
    expect(body.usdEstimate).toBeNull();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    apiCall: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());
const mockComputeRunEstimate = vi.hoisted(() => vi.fn());
// The route's local countMissingPromptDomains helper reads
// this. Default empty (fully covered) so none of the pre-existing shape
// assertions below pick up a promptGenBulk field — that component is
// exercised in tests/integration/api/projects/prompt-coverage.test.ts.
const mockAuditPromptFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // allocateRunNumber issues an atomic UPDATE … RETURNING via $queryRaw.
    $queryRaw: async () => [{ runNumber: 1 }],
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
    },
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
    finding: {
      count: (...args: unknown[]) => mockFindingCount(...args),
    },
    auditPrompt: {
      findMany: (...args: unknown[]) => mockAuditPromptFindMany(...args),
    },
  },
}));

vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: (...args: unknown[]) => mockComputeRunEstimate(...args),
}));

// The estimate resolves the engine as the launch does: the deploy's engine,
// unless a super-admin picks one.
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));

// The OpenRouter price is read over the network; a fixed per-domain price keeps
// the prompt-generation estimate offline and deterministic.
const mockComputeOpenRouterCost = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost: (...args: unknown[]) => mockComputeOpenRouterCost(...args),
}));

import { log } from "@/lib/logger";
import { GET } from "@/app/api/projects/[id]/runs/estimate/route";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { estimateJobCost } from "@/lib/usage/enforce";
import { P90_TOKENS } from "@/lib/usage/pricing";

const session = { user: { id: "user-1" } };
const superAdmin = { user: { id: "admin-1", isSuperAdmin: true } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (projectId = "p1", query = "") =>
  new NextRequest(`http://localhost/api/projects/${projectId}/runs/estimate${query}`);

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    repoType: "github_app",
    repoPath: "https://github.com/acme/widgets",
    branch: "main",
    useByok: false,
  });
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockFindingCount.mockResolvedValue(0);
  mockAuditPromptFindMany.mockResolvedValue([]);
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_api",
    backend: "claude_api",
    source: "environment",
  });
  mockComputeOpenRouterCost.mockResolvedValue(new Prisma.Decimal("0.0125"));
  mockComputeRunEstimate.mockResolvedValue({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  });
});

describe("GET /api/projects/[id]/runs/estimate", () => {
  it("returns 401 for unauthenticated requests", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(401);
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
    expect(mockComputeRunEstimate).not.toHaveBeenCalled();
  });

  it("returns 404 when the project is missing, soft-deleted, or owned by another user", async () => {
    mockProjectFindFirst.mockResolvedValue(null);

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Project not found" });
    expect(mockComputeRunEstimate).not.toHaveBeenCalled();
  });

  it("scopes the project lookup to the authenticated user and active projects", async () => {
    await GET(makeReq(), makeCtx("p1"));

    expect(mockProjectFindFirst).toHaveBeenCalledWith({
      where: { id: "p1", userId: "user-1", deletedAt: null },
      select: { id: true, repoType: true, repoPath: true, branch: true, useByok: true },
    });
  });

  it("returns the first-run model estimate shape", async () => {
    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      usdLow: 1,
      usdHigh: 3,
      usdEstimate: 2,
      estimatedTokens: 858_000,
      basis: "model",
      isFirstRun: true,
    });
    expect(mockComputeRunEstimate).toHaveBeenCalledWith("p1", {
      engine: "claude_api",
      model: undefined,
      comparative: false,
      prevOpenFindingCount: 0,
    });
  });

  it("returns the run-2+ history estimate shape when comparative is requested", async () => {
    // Comparative is opt-in — the caller must pass ?comparative=true
    // to get reconcile overhead folded into the estimate.
    mockComputeRunEstimate.mockResolvedValue({
      usdLow: 1.5,
      usdHigh: 2.5,
      usdEstimate: 2,
      estimatedTokens: 700_000,
      basis: "history_tokens",
      isFirstRun: false,
    });
    mockAuditRunFindFirst.mockResolvedValue({ id: "run-prev" });
    mockFindingCount.mockResolvedValue(7);

    const res = await GET(makeReq("p1", "?comparative=true"), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      usdLow: 1.5,
      usdHigh: 2.5,
      usdEstimate: 2,
      estimatedTokens: 700_000,
      basis: "history_tokens",
      isFirstRun: false,
    });
    expect(mockComputeRunEstimate).toHaveBeenCalledWith("p1", {
      engine: "claude_api",
      model: undefined,
      comparative: true,
      prevOpenFindingCount: 7,
    });
  });

  it("estimates against the run that the launch links: the latest one on the project's branch", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ id: "run-prev" });

    await GET(makeReq("p1", "?comparative=true"), makeCtx("p1"));

    expect(mockAuditRunFindFirst).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          projectId: "p1",
          deletedAt: null,
          status: "COMPLETED",
          OR: [{ branch: "main" }, { branch: null }],
        },
        orderBy: { completedAt: "desc" },
      })
    );
    expect(mockFindingCount).toHaveBeenCalledWith({
      where: expect.objectContaining({ auditResult: { auditRunId: "run-prev" } }),
    });
  });

  it("estimates against the latest run on the branch the user picked", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ id: "run-auth" });

    await GET(makeReq("p1", "?comparative=true&branch=fix%2Fauth"), makeCtx("p1"));

    expect(mockAuditRunFindFirst).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { projectId: "p1", deletedAt: null, status: "COMPLETED", branch: "fix/auth" },
      })
    );
    expect(mockFindingCount).toHaveBeenCalledWith({
      where: expect.objectContaining({ auditResult: { auditRunId: "run-auth" } }),
    });
  });

  it.each(["-x", "a/../b", "feature; rm"])("refuses the branch name %s", async (branch) => {
    const res = await GET(
      makeReq("p1", `?comparative=true&branch=${encodeURIComponent(branch)}`),
      makeCtx("p1")
    );

    expect(res.status).toBe(400);
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });

  it("default (no flag) is standalone even when a prior COMPLETED run exists", async () => {
    // The passive estimate must NOT fold in reconcile overhead unless asked.
    mockAuditRunFindFirst.mockResolvedValue({ id: "run-prev" });
    mockFindingCount.mockResolvedValue(7);

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    // No ?comparative=true → the prior-run lookup is skipped entirely.
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
    expect(mockComputeRunEstimate).toHaveBeenCalledWith("p1", {
      engine: "claude_api",
      model: undefined,
      comparative: false,
      prevOpenFindingCount: 0,
    });
  });

  it("?comparative=true with no prior COMPLETED run falls back to standalone", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const res = await GET(makeReq("p1", "?comparative=true"), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(mockAuditRunFindFirst).toHaveBeenCalledTimes(1);
    expect(mockComputeRunEstimate).toHaveBeenCalledWith("p1", {
      engine: "claude_api",
      model: undefined,
      comparative: false,
      prevOpenFindingCount: 0,
    });
  });

  // Both CLI engines run on a subscription: no per-call dollars, so the
  // estimate is tokens only. The estimate must not price the history with the
  // CLI's API-equivalent figure: CLI runs would fill the API spend ledger.
  it.each(["codex_cli", "claude_cli"] as const)("returns token-only estimates for %s", async (engine) => {
    mockGetAuthSession.mockResolvedValue(superAdmin);
    mockResolveAuditBackend.mockResolvedValue({ engine, backend: engine, source: "database" });

    const res = await GET(makeReq("p1", `?engine=${engine}`), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(mockResolveAuditBackend).toHaveBeenCalledExactlyOnceWith(engine, {
      allowMissingApiKey: false,
    });
    expect(await res.json()).toEqual({
      usdLow: null,
      usdHigh: null,
      usdEstimate: null,
      estimatedTokens: 858_000,
      basis: "model",
      isFirstRun: true,
    });
    expect(mockComputeRunEstimate).toHaveBeenCalledWith("p1", {
      engine,
      model: engine === "claude_cli" ? "sonnet" : "@default",
      comparative: false,
      prevOpenFindingCount: 0,
    });
  });

  it("ignores the engine and the model of a user who is not a super-admin", async () => {
    const res = await GET(
      makeReq("p1", "?engine=codex_cli&model=x-ai%2Fgrok-4.6"),
      makeCtx("p1")
    );

    expect(res.status).toBe(200);
    expect(mockResolveAuditBackend).toHaveBeenCalledExactlyOnceWith(undefined, {
      allowMissingApiKey: false,
    });
    expect(mockComputeRunEstimate).toHaveBeenCalledWith("p1", {
      engine: "claude_api",
      model: undefined,
      comparative: false,
      prevOpenFindingCount: 0,
    });
  });

  it("estimates the deploy's CLI engine without dollars for a user who is not a super-admin", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "environment",
    });

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect((await res.json()).usdEstimate).toBeNull();
  });

  it("refuses an explicit openrouter request without a model", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);

    const res = await GET(makeReq("p1", "?engine=openrouter"), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect(mockComputeRunEstimate).not.toHaveBeenCalled();
  });

  it("refuses a model that is not curated on the deploy's openrouter engine", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });

    const res = await GET(makeReq("p1", "?model=acme%2Fnot-curated"), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect(mockComputeRunEstimate).not.toHaveBeenCalled();
  });

  it("answers 400 with the reason when the engine cannot run", async () => {
    mockResolveAuditBackend.mockRejectedValue(
      new Error("OpenRouter engine selected but OPENROUTER_API_KEY is missing.")
    );

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "OpenRouter engine selected but OPENROUTER_API_KEY is missing."
    );
  });

  it("logs route entry for authenticated requests", async () => {
    await GET(makeReq(), makeCtx("p1"));

    expect(log.apiCall).toHaveBeenCalledWith("ProjectRunEstimate", "GET", {
      userId: "user-1",
      projectId: "p1",
      requestedEngine: null,
      requestedModel: null,
    });
  });
});

// The prompt generation a run triggers bills on the run's engine: on openrouter,
// at the OpenRouter price of the run's model.
describe("GET /api/projects/[id]/runs/estimate — promptGenBulk price", () => {
  // Three active domains without a project prompt.
  const threeMissing = [{ promptConfigs: [] }, { promptConfigs: [] }, { promptConfigs: [] }];

  beforeEach(() => {
    mockAuditPromptFindMany.mockResolvedValue(threeMissing);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });
  });

  it("prices the generation at the OpenRouter price of the picked model", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);

    const res = await GET(
      makeReq("p1", "?engine=openrouter&model=x-ai%2Fgrok-4.6"),
      makeCtx("p1")
    );

    expect(res.status).toBe(200);
    expect((await res.json()).promptGenBulk).toEqual({
      missingDomainCount: 3,
      usdEstimate: 0.0375,
    });
    expect(mockComputeOpenRouterCost).toHaveBeenCalledExactlyOnceWith(
      "x-ai/grok-4.6",
      P90_TOKENS.PROMPT_GENERATION.input,
      P90_TOKENS.PROMPT_GENERATION.output
    );
  });

  it("prices the default model for a user who is not a super-admin", async () => {
    const res = await GET(makeReq("p1", "?model=x-ai%2Fgrok-4.6"), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect((await res.json()).promptGenBulk).toEqual({
      missingDomainCount: 3,
      usdEstimate: 0.0375,
    });
    expect(mockComputeOpenRouterCost).toHaveBeenCalledExactlyOnceWith(
      defaultOpenRouterModelId(),
      P90_TOKENS.PROMPT_GENERATION.input,
      P90_TOKENS.PROMPT_GENERATION.output
    );
  });

  it("keeps the Anthropic price on an Anthropic-key engine", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_api",
      backend: "claude_api",
      source: "environment",
    });

    const res = await GET(makeReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect((await res.json()).promptGenBulk).toEqual({
      missingDomainCount: 3,
      usdEstimate: Number(estimateJobCost("PROMPT_GEN_BULK", { domainCount: 3 }).toFixed(4)),
    });
    expect(mockComputeOpenRouterCost).not.toHaveBeenCalled();
  });
});

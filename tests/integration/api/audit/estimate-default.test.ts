import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const envState = vi.hoisted(() => ({
  DEFAULT_PROJECT_CAP_USD: 10 as number | undefined,
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    DEFAULT_PROJECT_CAP_USD: envState.DEFAULT_PROJECT_CAP_USD,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
  }),
}));

// OpenRouter has its own price list: a fixed $20 for the 16 domains here.
const mockComputeOpenRouterCost = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost: (...args: unknown[]) => mockComputeOpenRouterCost(...args),
}));

// The deployment's engine. A super-admin's pick is the engine itself.
const deployState = vi.hoisted(() => ({ engine: "claude_api" }));
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));

import { Prisma } from "@/generated/prisma";
import { GET } from "@/app/api/audit/estimate-default/route";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";

beforeEach(() => {
  vi.clearAllMocks();
  envState.DEFAULT_PROJECT_CAP_USD = 10;
  deployState.engine = "claude_api";
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  mockComputeOpenRouterCost.mockResolvedValue(new Prisma.Decimal(20));
  mockResolveAuditBackend.mockImplementation(async (preferred?: string | null) => {
    const engine = preferred ?? deployState.engine;
    return { engine, backend: engine, source: preferred ? "database" : "auto" };
  });
});

describe("GET /api/audit/estimate-default", () => {
  it("returns 401 for unauthenticated requests", async () => {
    mockGetAuthSession.mockResolvedValueOnce(null);
    const res = await GET(new NextRequest("http://localhost/api/audit/estimate-default"));
    expect(res.status).toBe(401);
  });

  it("returns numeric estimate bands and default cap", async () => {
    const res = await GET(new NextRequest("http://localhost/api/audit/estimate-default"));
    expect(res.status).toBe(200);
    const body = await res.json();
    // 16 domains (B6) × $0.27/domain = $4.32 base + $0.50 reviewer overhead = $4.82;
    // model band ±50% → low $2.41, high $7.23.
    expect(body).toEqual({
      usdEstimate: 4.82,
      usdLow: 2.41,
      usdHigh: 7.23,
      defaultCapUsd: 10,
    });
  });

  it("returns a null default cap when DEFAULT_PROJECT_CAP_USD is unset", async () => {
    envState.DEFAULT_PROJECT_CAP_USD = undefined;
    const res = await GET(new NextRequest("http://localhost/api/audit/estimate-default"));
    expect(res.status).toBe(200);
    expect((await res.json()).defaultCapUsd).toBeNull();
  });
});

// The new-project wizard prices the engine a super-admin picks for Save & run,
// like the pre-flight of POST /api/projects. Anyone else gets the default engine.
describe("GET /api/audit/estimate-default, the picked engine", () => {
  const OPENROUTER = "http://localhost/api/audit/estimate-default?engine=openrouter&engineModel=x-ai/grok-4.6";

  it("prices the OpenRouter model a super-admin picked", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: true } });

    const res = await GET(new NextRequest(OPENROUTER));

    expect(res.status).toBe(200);
    expect(mockComputeOpenRouterCost).toHaveBeenCalledWith(
      "x-ai/grok-4.6",
      expect.any(Number),
      expect.any(Number)
    );
    // $20 + $0.50 reviewer overhead.
    expect((await res.json()).usdEstimate).toBe(20.5);
  });

  it("ignores the engine of a user who is not a super-admin", async () => {
    const res = await GET(new NextRequest(OPENROUTER));

    expect(res.status).toBe(200);
    expect(mockComputeOpenRouterCost).not.toHaveBeenCalled();
    expect((await res.json()).usdEstimate).toBe(4.82);
  });

  it("refuses an OpenRouter model outside the curated list", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: true } });

    const res = await GET(
      new NextRequest("http://localhost/api/audit/estimate-default?engine=openrouter&engineModel=nope/model")
    );

    expect(res.status).toBe(400);
    expect(mockComputeOpenRouterCost).not.toHaveBeenCalled();
  });
});

// A user who is not a super-admin gets the deployment's engine. On an OpenRouter
// deployment that is an OpenRouter run on the default model, so the estimate
// prices that model, not the Anthropic table.
describe("GET /api/audit/estimate-default, an OpenRouter deployment", () => {
  beforeEach(() => {
    deployState.engine = "openrouter";
  });

  it("prices the default OpenRouter model for a user who is not a super-admin", async () => {
    const res = await GET(new NextRequest("http://localhost/api/audit/estimate-default"));

    expect(res.status).toBe(200);
    expect(mockComputeOpenRouterCost).toHaveBeenCalledExactlyOnceWith(
      defaultOpenRouterModelId(),
      expect.any(Number),
      expect.any(Number)
    );
    // $20 + $0.50 reviewer overhead, not the $4.82 of the Anthropic table.
    expect((await res.json()).usdEstimate).toBe(20.5);
  });

  it("ignores the model a user who is not a super-admin names", async () => {
    const res = await GET(
      new NextRequest(
        "http://localhost/api/audit/estimate-default?engine=openrouter&engineModel=x-ai/grok-4.6"
      )
    );

    expect(res.status).toBe(200);
    expect(mockComputeOpenRouterCost).toHaveBeenCalledExactlyOnceWith(
      defaultOpenRouterModelId(),
      expect.any(Number),
      expect.any(Number)
    );
    expect((await res.json()).usdEstimate).toBe(20.5);
  });
});

// A BYOK project runs on the user's own key, so an Anthropic deployment needs no
// instance key for it. The wizard says when the new project uses BYOK.
describe("GET /api/audit/estimate-default, a BYOK project on a deployment with no instance key", () => {
  beforeEach(() => {
    mockResolveAuditBackend.mockImplementation(
      async (preferred?: string | null, opts?: { allowMissingApiKey?: boolean }) => {
        if (!opts?.allowMissingApiKey) throw new Error("ANTHROPIC_API_KEY is not set");
        const engine = preferred ?? deployState.engine;
        return { engine, backend: engine, source: "auto" };
      }
    );
  });

  it("estimates the run when the wizard says the project uses BYOK", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/audit/estimate-default?useByok=true")
    );

    expect(res.status).toBe(200);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(undefined, { allowMissingApiKey: true });
    expect((await res.json()).usdEstimate).toEqual(expect.any(Number));
  });

  it("still refuses a project on the instance key", async () => {
    const res = await GET(new NextRequest("http://localhost/api/audit/estimate-default"));

    expect(res.status).toBe(400);
  });

  it("refuses a useByok value that is not true or false", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/audit/estimate-default?useByok=yes")
    );

    expect(res.status).toBe(400);
    expect(mockResolveAuditBackend).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma";

const mockResolveAuditBackend = vi.fn();
const mockCheckByokKeyPreflight = vi.fn();
const mockAssertWithinCap = vi.fn();
const mockCheckProjectGithubAccess = vi.fn();
const mockGithubAccessErrorResponse = vi.fn();

// Break the @/lib/api/helpers → @/lib/auth → next-auth import chain (next-auth's
// next/server import fails to resolve under the jsdom test runner). The real
// response helpers are simple NextResponse.json wrappers.
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));
vi.mock("@/lib/audit/anthropic-key", () => ({
  checkByokKeyPreflight: (...args: unknown[]) => mockCheckByokKeyPreflight(...args),
}));
vi.mock("@/lib/usage/enforce", () => ({
  assertWithinCap: (...args: unknown[]) => mockAssertWithinCap(...args),
}));
vi.mock("@/lib/github/repo-access", () => ({
  checkProjectGithubAccess: (...args: unknown[]) => mockCheckProjectGithubAccess(...args),
  githubAccessErrorResponse: (...args: unknown[]) => mockGithubAccessErrorResponse(...args),
}));

import {
  gateLaunchSelection,
  resolveEngineSelection,
  resolveLaunchGate,
  type LaunchSelection,
} from "@/lib/audit/launch-gate";

const project = { id: "proj-1", useByok: false };
const byokProject = { id: "proj-1", useByok: true };
const session = { user: { id: "user-1" } };
const superAdminSession = { user: { id: "admin-1", isSuperAdmin: true } };
// A curated model that is not the first entry: the client's default.
const CURATED_MODEL = "x-ai/grok-4.6";

function capExceeded() {
  return {
    ok: false,
    currentSpend: new Prisma.Decimal(9),
    effectiveCap: new Prisma.Decimal(10),
    projected: new Prisma.Decimal(11),
    cycleEnd: new Date("2026-07-01T00:00:00.000Z"),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCheckByokKeyPreflight.mockResolvedValue({ ok: true });
  mockAssertWithinCap.mockResolvedValue({ ok: true });
  mockCheckProjectGithubAccess.mockResolvedValue({ ok: true });
});

describe("resolveLaunchGate", () => {
  it("returns managed key source for a CLI engine (no Anthropic key, no cap)", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_cli" });

    const gate = await resolveLaunchGate(project, session);

    expect(gate).toEqual({ engine: "claude_cli", keySource: "managed" });
    expect(mockAssertWithinCap).not.toHaveBeenCalled();
  });

  it("passes a BYOK project with a saved key — no plan check", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });

    const gate = await resolveLaunchGate(byokProject, session, {
      estimatedCost: new Prisma.Decimal(2),
    });

    expect(gate).toEqual({ engine: "claude_api", keySource: "byok" });
    expect(mockCheckByokKeyPreflight).toHaveBeenCalledWith("user-1");
    // BYOK spends the user's key, never the instance key, so it is never capped.
    expect(mockAssertWithinCap).not.toHaveBeenCalled();
  });

  it("returns a 400 when a BYOK project has no saved key", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "missing" });

    const gate = await resolveLaunchGate(byokProject, session, {
      byokMissingKeyMessage: "add your key",
    });

    expect(gate).toBeInstanceOf(NextResponse);
    expect((gate as NextResponse).status).toBe(400);
    await expect((gate as NextResponse).json()).resolves.toEqual({
      error: "add your key",
    });
  });

  it("returns a 400 when engine resolution fails", async () => {
    mockResolveAuditBackend.mockRejectedValue(new Error("bad engine"));

    const gate = await resolveLaunchGate(project, session);

    expect(gate).toBeInstanceOf(NextResponse);
    expect((gate as NextResponse).status).toBe(400);
  });

  it("returns 402 CAP_EXCEEDED when the instance key is over the project cap", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });
    mockAssertWithinCap.mockResolvedValue({
      ok: false,
      currentSpend: new Prisma.Decimal(9),
      effectiveCap: new Prisma.Decimal(10),
      projected: new Prisma.Decimal(11),
      cycleEnd: new Date("2026-07-01T00:00:00.000Z"),
    });

    const gate = await resolveLaunchGate(project, session, {
      estimatedCost: new Prisma.Decimal(2),
    });

    expect(gate).toBeInstanceOf(NextResponse);
    expect((gate as NextResponse).status).toBe(402);
    await expect((gate as NextResponse).json()).resolves.toMatchObject({
      code: "CAP_EXCEEDED",
    });
    expect(mockAssertWithinCap).toHaveBeenCalled();
  });

  it("passes the cap when within budget (managed Anthropic engine)", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });

    const gate = await resolveLaunchGate(project, session, {
      estimatedCost: new Prisma.Decimal(2),
    });

    expect(gate).toEqual({ engine: "claude_api", keySource: "managed" });
  });
});

describe("resolveLaunchGate — GitHub access", () => {
  it("returns the gate of today once the project's GitHub access is confirmed", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });

    const gate = await resolveLaunchGate(project, session, {
      estimatedCost: new Prisma.Decimal(2),
    });

    expect(gate).toEqual({ engine: "claude_api", keySource: "managed" });
    expect(mockCheckProjectGithubAccess).toHaveBeenCalledExactlyOnceWith("proj-1");
    expect(mockGithubAccessErrorResponse).not.toHaveBeenCalled();
  });

  it.each([
    ["github_access_lost", 409],
    ["github_unavailable", 503],
  ] as const)("returns the access check's own answer for %s", async (code, status) => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_cli" });
    const failure = { code, status };
    mockCheckProjectGithubAccess.mockResolvedValue({ ok: false, failure });
    const refusal = NextResponse.json({ error: code }, { status });
    mockGithubAccessErrorResponse.mockReturnValue(refusal);

    const gate = await resolveLaunchGate(project, session);

    expect(gate).toBe(refusal);
    expect(mockGithubAccessErrorResponse).toHaveBeenCalledExactlyOnceWith(failure);
  });

  // The local rules cost no GitHub request, so a launch they refuse makes none.
  it.each([
    [
      "the engine cannot run",
      400,
      () => mockResolveAuditBackend.mockRejectedValue(new Error("bad engine")),
    ],
    [
      "the BYOK key is missing",
      400,
      () => mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "missing" }),
    ],
    [
      "the BYOK key is invalid",
      403,
      () => mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "invalid" }),
    ],
  ] as const)("checks no GitHub access when %s", async (_case, status, arrange) => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });
    arrange();

    const gate = await resolveLaunchGate(byokProject, session);

    expect((gate as NextResponse).status).toBe(status);
    expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
  });

  it("checks no GitHub access when the project is over its cap", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });
    mockAssertWithinCap.mockResolvedValue({
      ok: false,
      currentSpend: new Prisma.Decimal(9),
      effectiveCap: new Prisma.Decimal(10),
      projected: new Prisma.Decimal(11),
      cycleEnd: new Date("2026-07-01T00:00:00.000Z"),
    });

    const gate = await resolveLaunchGate(project, session, {
      estimatedCost: new Prisma.Decimal(2),
    });

    expect((gate as NextResponse).status).toBe(402);
    expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
  });

  // A database error is not a GitHub refusal: the route's own error path answers it.
  it("lets an error of the access check reach the caller", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_cli" });
    mockCheckProjectGithubAccess.mockRejectedValue(new Error("database is down"));

    await expect(resolveLaunchGate(project, session)).rejects.toThrow("database is down");
    expect(mockGithubAccessErrorResponse).not.toHaveBeenCalled();
  });

  // The callers of resolveLaunchGate filter the engine themselves, and a
  // generation on openrouter names no model.
  it("does not ask for a model when the caller requests openrouter", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "openrouter" });

    const gate = await resolveLaunchGate(project, session, { requestedEngine: "openrouter" });

    expect(gate).toEqual({ engine: "openrouter", keySource: "managed" });
    expect(mockResolveAuditBackend).toHaveBeenCalledExactlyOnceWith("openrouter", {
      allowMissingApiKey: false,
    });
  });
});

describe("resolveEngineSelection", () => {
  it("drops the engine and the model of a user who is not a super-admin", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "openrouter" });

    const selection = await resolveEngineSelection(project, session, {
      engine: "codex_cli",
      engineModel: CURATED_MODEL,
    });

    expect(selection).toEqual({ engine: "openrouter", engineModel: null, keySource: "managed" });
    expect(mockResolveAuditBackend).toHaveBeenCalledExactlyOnceWith(undefined, {
      allowMissingApiKey: false,
    });
  });

  it("drops the model of a non-admin even with an explicit openrouter request", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "openrouter" });

    const selection = await resolveEngineSelection(
      project,
      { user: { id: "user-1", isSuperAdmin: false } },
      { engine: "openrouter", engineModel: CURATED_MODEL }
    );

    expect(selection).toEqual({ engine: "openrouter", engineModel: null, keySource: "managed" });
    expect(mockResolveAuditBackend).toHaveBeenCalledExactlyOnceWith(undefined, {
      allowMissingApiKey: false,
    });
  });

  it("keeps the engine and the curated model a super-admin picks", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "openrouter" });

    const selection = await resolveEngineSelection(project, superAdminSession, {
      engine: "openrouter",
      engineModel: CURATED_MODEL,
    });

    expect(selection).toEqual({
      engine: "openrouter",
      engineModel: CURATED_MODEL,
      keySource: "managed",
    });
    expect(mockResolveAuditBackend).toHaveBeenCalledExactlyOnceWith("openrouter", {
      allowMissingApiKey: false,
    });
  });

  it("keeps a super-admin's curated model on the default openrouter engine", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "openrouter" });

    const selection = await resolveEngineSelection(project, superAdminSession, {
      engineModel: CURATED_MODEL,
    });

    expect(selection).toEqual({
      engine: "openrouter",
      engineModel: CURATED_MODEL,
      keySource: "managed",
    });
  });

  it("refuses a super-admin's uncurated model on the default openrouter engine", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "openrouter" });

    const selection = await resolveEngineSelection(project, superAdminSession, {
      engineModel: "acme/not-curated",
    });

    expect(selection).toBeInstanceOf(NextResponse);
    expect((selection as NextResponse).status).toBe(400);
    await expect((selection as NextResponse).json()).resolves.toMatchObject({
      error: "OpenRouter requires a valid curated model.",
    });
  });

  it("refuses an uncurated model on an explicit openrouter request", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "openrouter" });

    const selection = await resolveEngineSelection(project, superAdminSession, {
      engine: "openrouter",
      engineModel: "acme/not-curated",
    });

    expect((selection as NextResponse).status).toBe(400);
  });

  it("refuses an explicit openrouter request without a model, before it resolves the engine", async () => {
    const selection = await resolveEngineSelection(project, superAdminSession, {
      engine: "openrouter",
      engineModel: null,
    });

    expect(selection).toBeInstanceOf(NextResponse);
    expect((selection as NextResponse).status).toBe(400);
    expect(mockResolveAuditBackend).not.toHaveBeenCalled();
  });

  it("drops the model when the resolved engine is not openrouter", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });

    const selection = await resolveEngineSelection(project, superAdminSession, {
      engine: "claude_api",
      engineModel: CURATED_MODEL,
    });

    expect(selection).toEqual({ engine: "claude_api", engineModel: null, keySource: "managed" });
  });

  it("tags an Anthropic-key engine on a BYOK project as byok", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_sdk" });

    const selection = await resolveEngineSelection(byokProject, session, {});

    expect(selection).toEqual({ engine: "claude_sdk", engineModel: null, keySource: "byok" });
    expect(mockResolveAuditBackend).toHaveBeenCalledExactlyOnceWith(undefined, {
      allowMissingApiKey: true,
    });
  });

  it("tags openrouter on a BYOK project as managed: OpenRouter has no BYOK", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "openrouter" });

    const selection = await resolveEngineSelection(byokProject, session, {});

    expect(selection).toEqual({ engine: "openrouter", engineModel: null, keySource: "managed" });
  });

  it("returns a 400 with the reason when the engine cannot run", async () => {
    mockResolveAuditBackend.mockRejectedValue(new Error("bad engine"));

    const selection = await resolveEngineSelection(project, superAdminSession, {
      engine: "claude_api",
    });

    expect((selection as NextResponse).status).toBe(400);
    await expect((selection as NextResponse).json()).resolves.toMatchObject({
      error: "bad engine",
    });
  });

  it("runs neither the BYOK pre-flight, the cap nor the GitHub access check", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });

    await resolveEngineSelection(byokProject, session, {});

    expect(mockCheckByokKeyPreflight).not.toHaveBeenCalled();
    expect(mockAssertWithinCap).not.toHaveBeenCalled();
    expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
  });
});

describe("gateLaunchSelection", () => {
  const openRouterSelection: LaunchSelection = {
    engine: "openrouter",
    engineModel: CURATED_MODEL,
    keySource: "managed",
  };

  it("returns 402 CAP_EXCEEDED when the estimate takes the project over its cap", async () => {
    mockAssertWithinCap.mockResolvedValue(capExceeded());
    const estimatedCost = new Prisma.Decimal(2);

    const refusal = await gateLaunchSelection(project, session, openRouterSelection, {
      estimatedCost,
    });

    expect(refusal).toBeInstanceOf(NextResponse);
    expect(refusal?.status).toBe(402);
    await expect(refusal?.json()).resolves.toEqual({
      error: "Project cap exceeded",
      code: "CAP_EXCEEDED",
      details: {
        currentSpend: 9,
        effectiveCap: 10,
        projectedCost: 2,
        projected: 11,
        cycleEnd: "2026-07-01T00:00:00.000Z",
      },
    });
    expect(mockAssertWithinCap).toHaveBeenCalledExactlyOnceWith({
      projectId: "proj-1",
      estimatedCost,
    });
  });

  it("returns null within the cap, and checks no GitHub access", async () => {
    const refusal = await gateLaunchSelection(project, session, openRouterSelection, {
      estimatedCost: new Prisma.Decimal(2),
    });

    expect(refusal).toBeNull();
    expect(mockAssertWithinCap).toHaveBeenCalledTimes(1);
    expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
  });

  it("checks no cap without an estimate", async () => {
    const refusal = await gateLaunchSelection(project, session, openRouterSelection);

    expect(refusal).toBeNull();
    expect(mockAssertWithinCap).not.toHaveBeenCalled();
  });

  it.each([
    ["a CLI engine", { engine: "claude_cli", engineModel: null, keySource: "managed" }],
    ["a BYOK key", { engine: "claude_api", engineModel: null, keySource: "byok" }],
  ] as const)("never caps %s", async (_case, selection) => {
    mockAssertWithinCap.mockResolvedValue(capExceeded());

    const refusal = await gateLaunchSelection(byokProject, session, selection, {
      estimatedCost: new Prisma.Decimal(2),
    });

    expect(refusal).toBeNull();
    expect(mockAssertWithinCap).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", 400, { error: "add your key" }],
    [
      "invalid",
      403,
      {
        error:
          "Your Anthropic API key is marked invalid. Test or replace it in Settings → Integrations.",
      },
    ],
  ] as const)("refuses a BYOK launch when the key is %s", async (reason, status, body) => {
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason });

    const refusal = await gateLaunchSelection(
      byokProject,
      session,
      { engine: "claude_api", engineModel: null, keySource: "byok" },
      { estimatedCost: new Prisma.Decimal(2), byokMissingKeyMessage: "add your key" }
    );

    expect(refusal?.status).toBe(status);
    await expect(refusal?.json()).resolves.toEqual(body);
    expect(mockCheckByokKeyPreflight).toHaveBeenCalledExactlyOnceWith("user-1");
    expect(mockAssertWithinCap).not.toHaveBeenCalled();
  });

  it("runs no BYOK pre-flight on a managed selection", async () => {
    await gateLaunchSelection(byokProject, session, {
      engine: "claude_cli",
      engineModel: null,
      keySource: "managed",
    });

    expect(mockCheckByokKeyPreflight).not.toHaveBeenCalled();
  });
});

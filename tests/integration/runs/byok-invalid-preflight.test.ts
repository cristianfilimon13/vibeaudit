import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockCheckByokKeyPreflight = vi.hoisted(() => vi.fn());
const mockAssertWithinCap = vi.hoisted(() => vi.fn());

// Partial-mock backend so isAnthropicKeyEngine stays real (claude_api → true)
// while resolveAuditBackend is stubbed.
vi.mock("@/lib/audit/backend", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/backend")>();
  return { ...original, resolveAuditBackend: mockResolveAuditBackend };
});

vi.mock("@/lib/audit/anthropic-key", () => ({
  checkByokKeyPreflight: (...a: unknown[]) => mockCheckByokKeyPreflight(...a),
}));

vi.mock("@/lib/usage/enforce", () => ({
  assertWithinCap: (...a: unknown[]) => mockAssertWithinCap(...a),
}));
// The GitHub access check is not under test here: it confirms every project.
vi.mock("@/lib/github/repo-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-access")>()),
  checkProjectGithubAccess: async () => ({ ok: true }),
}));

import { resolveLaunchGate } from "@/lib/audit/launch-gate";
import { NextResponse } from "next/server";

const project = { id: "proj-1", useByok: true };
const session = { user: { id: "user-1" } };

describe("resolveLaunchGate — BYOK key-status pre-flight", () => {
  beforeEach(() => {
    mockResolveAuditBackend.mockReset();
    mockCheckByokKeyPreflight.mockReset();
    mockAssertWithinCap.mockReset();
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });
  });

  it("returns 403 when the BYOK key is marked invalid", async () => {
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "invalid" });

    const result = await resolveLaunchGate(project, session);

    expect(result).toBeInstanceOf(NextResponse);
    const res = result as NextResponse;
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/invalid/i);
    expect(body.error).toMatch(/test or replace/i);
  });

  it("returns 400 (not 403) when the BYOK key is missing", async () => {
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "missing" });

    const result = await resolveLaunchGate(project, session);

    expect(result).toBeInstanceOf(NextResponse);
    expect((result as NextResponse).status).toBe(400);
  });

  it("resolves the gate when the BYOK key is present and valid", async () => {
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: true });

    const result = await resolveLaunchGate(project, session);

    expect(result).not.toBeInstanceOf(NextResponse);
    expect(result).toEqual({ engine: "claude_api", keySource: "byok" });
  });

  it("consults key status (not just presence) — invalid blocks even when a key exists", async () => {
    // Regression guard for the original finding: presence-only gating would let
    // this run proceed. The status check must reject it.
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "invalid" });

    const result = await resolveLaunchGate(project, session, {
      estimatedCost: undefined,
    });

    expect((result as NextResponse).status).toBe(403);
    // The cap check must never run once the key is rejected.
    expect(mockAssertWithinCap).not.toHaveBeenCalled();
  });
});

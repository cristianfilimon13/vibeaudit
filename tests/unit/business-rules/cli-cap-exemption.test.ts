import { Prisma } from "@/generated/prisma";
import { resolveLaunchGate } from "@/lib/audit/launch-gate";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockCheckByokKeyPreflight = vi.hoisted(() => vi.fn());
const mockAssertWithinCap = vi.hoisted(() => vi.fn());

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
// The GitHub access check is not under test here: it confirms every project.
vi.mock("@/lib/github/repo-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-access")>()),
  checkProjectGithubAccess: async () => ({ ok: true }),
}));

const session = { user: { id: "user-1" } };

describe("business rule: CLI engines bypass managed Anthropic cap checks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAssertWithinCap.mockResolvedValue({ ok: true });
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: true });
  });

  it.each(["claude_cli", "codex_cli"] as const)(
    "does not call assertWithinCap for %s even when an estimate is supplied",
    async (engine) => {
      mockResolveAuditBackend.mockResolvedValue({ engine });

      const gate = await resolveLaunchGate(
        { id: "project-1", useByok: false },
        session,
        { estimatedCost: new Prisma.Decimal("999") }
      );

      expect(gate).toEqual({ engine, keySource: "managed" });
      expect(mockAssertWithinCap).not.toHaveBeenCalled();
      expect(mockCheckByokKeyPreflight).not.toHaveBeenCalled();
    }
  );

  it("still enforces the cap for managed Anthropic API-key engines", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api" });

    await resolveLaunchGate(
      { id: "project-1", useByok: false },
      session,
      { estimatedCost: new Prisma.Decimal("1") }
    );

    expect(mockAssertWithinCap).toHaveBeenCalledWith({
      projectId: "project-1",
      estimatedCost: new Prisma.Decimal("1"),
    });
  });
});

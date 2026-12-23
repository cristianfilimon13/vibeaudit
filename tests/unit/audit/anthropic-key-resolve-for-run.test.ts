import { describe, it, expect, vi, beforeEach } from "vitest";

// resolveClaudeKeyForRun derives the payer from the run's immutable
// keySource, NOT from the mutable project.useByok. A byok run must resolve the
// user's CURRENT key (or throw) and NEVER fall back to managed credit.

const mockUserFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => mockUserFindUnique(...a) },
  },
}));

const mockDecrypt = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crypto/anthropic-key-encryption", () => ({
  decryptAnthropicKey: (...a: unknown[]) => mockDecrypt(...a),
}));

import { resolveClaudeKeyForRun } from "@/lib/audit/anthropic-key";

const project = { id: "project-1", userId: "user-1", useByok: false };

beforeEach(() => {
  vi.clearAllMocks();
  mockDecrypt.mockReturnValue("sk-decrypted");
});

describe("resolveClaudeKeyForRun", () => {
  it("keySource=byok + valid key → returns byok with the user's current key", async () => {
    mockUserFindUnique.mockResolvedValue({
      anthropicApiKeyEncrypted: "enc",
      anthropicApiKeyStatus: "valid",
    });

    const result = await resolveClaudeKeyForRun({ keySource: "byok", project });

    expect(result).toEqual({ source: "byok", apiKey: "sk-decrypted" });
    expect(mockDecrypt).toHaveBeenCalledWith("enc");
  });

  it("keySource=byok + missing key → throws, never returns managed", async () => {
    mockUserFindUnique.mockResolvedValue({
      anthropicApiKeyEncrypted: null,
      anthropicApiKeyStatus: null,
    });

    await expect(
      resolveClaudeKeyForRun({ keySource: "byok", project })
    ).rejects.toThrow(/BYOK/i);
  });

  it("keySource=byok + invalid status → throws, never returns managed", async () => {
    mockUserFindUnique.mockResolvedValue({
      anthropicApiKeyEncrypted: "enc",
      anthropicApiKeyStatus: "invalid",
    });

    await expect(
      resolveClaudeKeyForRun({ keySource: "byok", project })
    ).rejects.toThrow(/invalid/i);
  });

  it("keySource=managed → managed, no user query", async () => {
    const result = await resolveClaudeKeyForRun({
      keySource: "managed",
      project: { ...project, useByok: true },
    });

    expect(result).toEqual({ source: "managed" });
    expect(mockUserFindUnique).not.toHaveBeenCalled();
  });

  it("keySource=null (legacy) → derives from project (useByok:false → managed)", async () => {
    const result = await resolveClaudeKeyForRun({ keySource: null, project });

    expect(result).toEqual({ source: "managed" });
  });

  it("keySource=null (legacy) + project.useByok:true → derives byok from project", async () => {
    mockUserFindUnique.mockResolvedValue({
      anthropicApiKeyEncrypted: "enc",
      anthropicApiKeyStatus: "valid",
    });

    const result = await resolveClaudeKeyForRun({
      keySource: null,
      project: { ...project, useByok: true },
    });

    expect(result).toEqual({ source: "byok", apiKey: "sk-decrypted" });
  });
});

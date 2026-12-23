import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ RATE_LIMIT_CREDENTIAL_PER_MIN: 5 }),
}));

vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(null),
}));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockUserUpdate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
      update: (...args: unknown[]) => mockUserUpdate(...args),
    },
  },
}));

const mockVerifyAnthropicApiKey = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/anthropic-key", () => ({
  verifyAnthropicApiKey: (...args: unknown[]) => mockVerifyAnthropicApiKey(...args),
  normalizeAnthropicKeyError: (error: unknown) =>
    error instanceof Error ? error.message : "Anthropic key verification failed.",
}));

const mockEncryptAnthropicKey = vi.hoisted(() => vi.fn());
const mockDecryptAnthropicKey = vi.hoisted(() => vi.fn());
const mockMaskAnthropicKey = vi.hoisted(() => vi.fn());

vi.mock("@/lib/crypto/anthropic-key-encryption", () => ({
  encryptAnthropicKey: (...args: unknown[]) => mockEncryptAnthropicKey(...args),
  decryptAnthropicKey: (...args: unknown[]) => mockDecryptAnthropicKey(...args),
  maskAnthropicKey: (...args: unknown[]) => mockMaskAnthropicKey(...args),
}));

import { DELETE, GET, POST, PUT } from "@/app/api/user/anthropic-key/route";

const session = { user: { id: "user-1" } };
const apiKey = "sk-ant-api03-" + "a".repeat(32);

const makePutReq = (body: object) =>
  new NextRequest("http://localhost/api/user/anthropic-key", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockVerifyAnthropicApiKey.mockResolvedValue(undefined);
  mockEncryptAnthropicKey.mockReturnValue("enc-key");
  mockDecryptAnthropicKey.mockReturnValue(apiKey);
  mockMaskAnthropicKey.mockReturnValue("sk-ant-...aaaa");
  mockUserUpdate.mockResolvedValue({});
});

describe("GET /api/user/anthropic-key", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("returns missing when no key is stored", async () => {
    mockUserFindUnique.mockResolvedValue({ anthropicApiKeyEncrypted: null });
    const res = await GET();
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      configured: false,
      masked: null,
      status: "missing",
    });
  });

  it("returns masked status for a stored key", async () => {
    mockUserFindUnique.mockResolvedValue({ anthropicApiKeyEncrypted: "enc" });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      configured: true,
      masked: "sk-ant-...aaaa",
      status: "valid",
    });
    expect(mockDecryptAnthropicKey).toHaveBeenCalledWith("enc");
  });
});

describe("PUT /api/user/anthropic-key", () => {
  it("validates key format before verification", async () => {
    const res = await PUT(makePutReq({ apiKey: "bad-key" }));
    expect(res.status).toBe(400);
    expect(mockVerifyAnthropicApiKey).not.toHaveBeenCalled();
  });

  it("rejects keys Anthropic will not verify", async () => {
    mockVerifyAnthropicApiKey.mockRejectedValue(new Error("invalid"));
    const res = await PUT(makePutReq({ apiKey }));
    expect(res.status).toBe(400);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it("encrypts and stores a verified key", async () => {
    const res = await PUT(makePutReq({ apiKey }));
    expect(res.status).toBe(200);
    expect(mockVerifyAnthropicApiKey).toHaveBeenCalledWith(apiKey);
    expect(mockEncryptAnthropicKey).toHaveBeenCalledWith(apiKey);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        anthropicApiKeyEncrypted: "enc-key",
        anthropicApiKeyStatus: "valid",
        anthropicApiKeyLastVerifiedAt: expect.any(Date),
      },
    });
  });
});

describe("POST /api/user/anthropic-key", () => {
  it("tests the stored key", async () => {
    mockUserFindUnique.mockResolvedValue({ anthropicApiKeyEncrypted: "enc" });
    const res = await POST();
    expect(res.status).toBe(200);
    expect(mockDecryptAnthropicKey).toHaveBeenCalledWith("enc");
    expect(mockVerifyAnthropicApiKey).toHaveBeenCalledWith(apiKey);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        anthropicApiKeyStatus: "valid",
        anthropicApiKeyLastVerifiedAt: expect.any(Date),
      },
    });
  });

  it("marks the stored key invalid when verification fails", async () => {
    mockUserFindUnique.mockResolvedValue({ anthropicApiKeyEncrypted: "enc" });
    mockVerifyAnthropicApiKey.mockRejectedValue(new Error("invalid"));
    const res = await POST();
    expect(res.status).toBe(400);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { anthropicApiKeyStatus: "invalid" },
    });
  });
});

describe("DELETE /api/user/anthropic-key", () => {
  it("clears the stored key", async () => {
    const res = await DELETE();
    expect(res.status).toBe(200);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        anthropicApiKeyEncrypted: null,
        anthropicApiKeyStatus: null,
        anthropicApiKeyLastVerifiedAt: null,
      },
    });
  });
});

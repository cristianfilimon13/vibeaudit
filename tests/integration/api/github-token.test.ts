import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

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
      findUnique: (...a: unknown[]) => mockUserFindUnique(...a),
      update: (...a: unknown[]) => mockUserUpdate(...a),
    },
  },
}));

const mockVerifyConnection = vi.hoisted(() => vi.fn());

vi.mock("@/lib/github/client", () => ({
  verifyConnection: (...a: unknown[]) => mockVerifyConnection(...a),
}));

const mockEncryptToken = vi.hoisted(() => vi.fn());
const mockDecryptToken = vi.hoisted(() => vi.fn());
const mockMaskToken = vi.hoisted(() => vi.fn());

vi.mock("@/lib/crypto/token-encryption", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/crypto/token-encryption")>();
  return {
    encryptToken: (...a: unknown[]) => mockEncryptToken(...a),
    decryptToken: (...a: unknown[]) => mockDecryptToken(...a),
    maskToken: (...a: unknown[]) => mockMaskToken(...a),
    credentialPrefixForLog: original.credentialPrefixForLog,
  };
});

import { GET, PUT, DELETE } from "@/app/api/user/github-token/route";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { log } from "@/lib/logger";

const session = { user: { id: "user-1" } };

const makePutReq = (body: object) =>
  new NextRequest("http://localhost/api/user/github-token", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockMaskToken.mockImplementation((t: string) => `ghp_...${t.slice(-4)}`);
  mockEncryptToken.mockReturnValue("enc-ciphertext");
  mockDecryptToken.mockReturnValue("ghp_decrypted_xyz");
  mockUserUpdate.mockResolvedValue({});
});

describe("GET /api/user/github-token", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("returns configured=false when no token stored", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: null });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ configured: false, masked: null });
    expect(mockVerifyConnection).not.toHaveBeenCalled();
  });

  it("returns configured=true with masked + login on valid token", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockVerifyConnection.mockResolvedValue({
      login: "octocat",
      scopes: ["repo"],
    });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.configured).toBe(true);
    expect(body.masked).toBe("ghp_..._xyz");
    expect(body.login).toBe("octocat");
    expect(body.scopes).toEqual(["repo"]);
  });

  it("returns configured=true with error when token expired", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockVerifyConnection.mockRejectedValue(
      new Error("GitHub token is invalid or expired")
    );
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.configured).toBe(true);
    expect(body.error).toMatch(/invalid or expired/);
    expect(body).not.toHaveProperty("login");
  });

  it("scopes findUnique to session.user.id", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: null });
    await GET();
    const call = mockUserFindUnique.mock.calls[0][0];
    expect(call.where).toEqual({ id: "user-1" });
  });
});

// Every GET with a saved token asks GitHub. A per-user limit bounds those
// calls; over it, Settings gets the stored state and no error.
describe("GET /api/user/github-token check limit", () => {
  const LIMIT = {
    windowMs: 60_000,
    maxRequests: 5,
  };

  function overTheLimit() {
    vi.mocked(enforceUserRateLimit).mockResolvedValueOnce(
      NextResponse.json({ error: "Too many requests" }, { status: 429 })
    );
  }

  // A 429 queued here and not used would reach the next test's PUT.
  afterEach(() => {
    vi.mocked(enforceUserRateLimit).mockReset().mockResolvedValue(null);
  });

  it("over the limit: answers from the stored state, without asking GitHub", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    overTheLimit();

    const res = await GET();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      configured: true,
      masked: "ghp_..._xyz",
      checked: false,
    });
    expect(mockVerifyConnection).not.toHaveBeenCalled();
    expect(enforceUserRateLimit).toHaveBeenCalledWith(
      "user-1",
      "github-token-verify",
      LIMIT
    );
  });

  it("under the limit: checks with GitHub and returns login and scopes", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockVerifyConnection.mockResolvedValue({ login: "octocat", scopes: ["repo"] });

    const res = await GET();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      configured: true,
      masked: "ghp_..._xyz",
      checked: true,
      login: "octocat",
      scopes: ["repo"],
    });
    expect(mockVerifyConnection).toHaveBeenCalledWith("ghp_decrypted_xyz");
    expect(enforceUserRateLimit).toHaveBeenCalledWith(
      "user-1",
      "github-token-verify",
      LIMIT
    );
  });

  it("under the limit: a failed check is still a check", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockVerifyConnection.mockRejectedValue(
      new Error("GitHub token is invalid or expired")
    );

    const res = await GET();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      configured: true,
      masked: "ghp_..._xyz",
      checked: true,
      error: "GitHub token is invalid or expired",
    });
  });

  it("counts nothing when no token is stored or it does not decrypt", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: null });
    await GET();

    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockDecryptToken.mockImplementation(() => {
      throw new Error("bad ciphertext");
    });
    const res = await GET();

    expect((await res.json()).masked).toBeNull();
    expect(enforceUserRateLimit).not.toHaveBeenCalled();
    expect(mockVerifyConnection).not.toHaveBeenCalled();
  });
});

describe("PUT /api/user/github-token", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await PUT(makePutReq({ token: "ghp_" + "a".repeat(40) }));
    expect(res.status).toBe(401);
  });

  it("returns 400 for invalid body (missing token)", async () => {
    const res = await PUT(makePutReq({}));
    expect(res.status).toBe(400);
    expect(mockVerifyConnection).not.toHaveBeenCalled();
  });

  it("returns 400 for token without ghp_ or github_pat_ prefix", async () => {
    const res = await PUT(makePutReq({ token: "x".repeat(45) }));
    expect(res.status).toBe(400);
    expect(mockVerifyConnection).not.toHaveBeenCalled();
  });

  it("returns 400 when verifyConnection fails", async () => {
    mockVerifyConnection.mockRejectedValue(
      new Error("GitHub token is invalid or expired")
    );
    const res = await PUT(makePutReq({ token: "ghp_" + "a".repeat(40) }));
    expect(res.status).toBe(400);
    expect(mockUserUpdate).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.error).toMatch(/invalid or expired/);
  });

  it("encrypts and saves valid token", async () => {
    mockVerifyConnection.mockResolvedValue({
      login: "octocat",
      scopes: ["repo"],
    });
    const res = await PUT(makePutReq({ token: "ghp_" + "a".repeat(40) }));
    expect(res.status).toBe(200);
    expect(mockEncryptToken).toHaveBeenCalledWith("ghp_" + "a".repeat(40));
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { githubTokenEncrypted: "enc-ciphertext" },
    });
    const body = await res.json();
    expect(body.login).toBe("octocat");
    expect(body.masked).toContain("ghp_...");
  });
});

// A log line names the kind of credential, never a piece of its value. The
// Settings response still shows the last 4 characters (`masked`).
describe("github-token log metadata", () => {
  const TOKEN = "ghp_" + "a".repeat(36) + "Wxyz";
  const LAST4 = TOKEN.slice(-4);

  function everyLogMetadata(): string {
    return JSON.stringify([
      vi.mocked(log.info).mock.calls,
      vi.mocked(log.warn).mock.calls,
      vi.mocked(log.error).mock.calls,
      vi.mocked(log.debug).mock.calls,
    ]);
  }

  it("PUT rejected: logs the credential prefix only", async () => {
    mockVerifyConnection.mockRejectedValue(new Error("GitHub token is invalid or expired"));

    const res = await PUT(makePutReq({ token: TOKEN }));

    expect(res.status).toBe(400);
    expect(log.warn).toHaveBeenCalledWith(
      "[GithubToken] PUT rejected",
      expect.objectContaining({ credentialPrefix: "ghp_" })
    );
    expect(everyLogMetadata()).not.toContain(LAST4);
  });

  it("PUT without the repo scope: logs the credential prefix only", async () => {
    mockVerifyConnection.mockResolvedValue({ login: "octocat", scopes: ["read:user"] });

    const res = await PUT(makePutReq({ token: TOKEN }));

    expect(res.status).toBe(400);
    expect(log.warn).toHaveBeenCalledWith(
      "[GithubToken] PUT rejected — missing repo scope",
      expect.objectContaining({ credentialPrefix: "ghp_" })
    );
    expect(everyLogMetadata()).not.toContain(LAST4);
  });

  it("PUT saved with unverifiable scopes: logs the credential prefix only", async () => {
    mockVerifyConnection.mockResolvedValue({ login: "octocat", scopes: [] });

    const res = await PUT(makePutReq({ token: TOKEN }));

    expect(res.status).toBe(200);
    expect(log.warn).toHaveBeenCalledWith(
      "[GithubToken] PUT accepted with unverifiable scopes (fine-grained PAT)",
      expect.objectContaining({ credentialPrefix: "ghp_" })
    );
    expect(log.info).toHaveBeenCalledWith(
      "[GithubToken] Saved",
      expect.objectContaining({ credentialPrefix: "ghp_", login: "octocat" })
    );
    expect(everyLogMetadata()).not.toContain(LAST4);
    // Settings still gets the last 4 characters.
    expect((await res.json()).masked).toBe(`ghp_...${LAST4}`);
  });

  it("GET with a failed verification: logs the credential prefix only", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockDecryptToken.mockReturnValue(TOKEN);
    mockVerifyConnection.mockRejectedValue(new Error("GitHub token is invalid or expired"));

    const res = await GET();

    expect(res.status).toBe(200);
    expect(log.warn).toHaveBeenCalledWith(
      "[GithubToken] Verification failed",
      expect.objectContaining({ credentialPrefix: "ghp_" })
    );
    expect(everyLogMetadata()).not.toContain(LAST4);
    expect((await res.json()).masked).toBe(`ghp_...${LAST4}`);
  });
});

describe("DELETE /api/user/github-token", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await DELETE();
    expect(res.status).toBe(401);
  });

  it("clears the stored token", async () => {
    const res = await DELETE();
    expect(res.status).toBe(200);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { githubTokenEncrypted: null },
    });
    const body = await res.json();
    expect(body).toEqual({ configured: false, masked: null });
  });
});

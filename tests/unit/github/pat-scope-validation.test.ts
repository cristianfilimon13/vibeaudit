import { describe, it, expect, vi, beforeEach } from "vitest";

// PUT /api/user/github-token gates on the `repo` scope at save
// time. Classic PATs that report scopes but omit `repo` → 400. Fine-grained PATs
// (empty x-oauth-scopes) → accepted with a warning. PAT with `repo` → saved.

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  verifyConnection: vi.fn(),
  enforceUserRateLimit: vi.fn(async () => null),
  userUpdate: vi.fn(async () => ({})),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/github/client", () => ({ verifyConnection: mocks.verifyConnection }));
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: mocks.enforceUserRateLimit,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { user: { update: mocks.userUpdate } },
}));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ RATE_LIMIT_CREDENTIAL_PER_MIN: 10 }),
}));
vi.mock("@/lib/crypto/token-encryption", () => ({
  encryptToken: () => "ciphertext",
  decryptToken: () => "ghp_decrypted",
  maskToken: () => "ghp_***",
  credentialPrefixForLog: () => "ghp_",
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { PUT } from "@/app/api/user/github-token/route";
import { NextRequest } from "next/server";

function putRequest(token: string): NextRequest {
  return new NextRequest("http://localhost/api/user/github-token", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "user-1" } });
  mocks.enforceUserRateLimit.mockResolvedValue(null);
});

const CLASSIC_PAT = `ghp_${"a".repeat(40)}`;
const FINE_GRAINED_PAT = `github_pat_${"b".repeat(40)}`;

describe("PAT scope validation", () => {
  it("rejects a classic PAT missing the repo scope with 400", async () => {
    mocks.verifyConnection.mockResolvedValue({ login: "octocat", scopes: ["read:org"] });

    const res = await PUT(putRequest(CLASSIC_PAT));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("repo scope");
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it("accepts a classic PAT with the repo scope", async () => {
    mocks.verifyConnection.mockResolvedValue({ login: "octocat", scopes: ["repo", "read:org"] });

    const res = await PUT(putRequest(CLASSIC_PAT));

    expect(res.status).toBe(200);
    expect(mocks.userUpdate).toHaveBeenCalledTimes(1);
  });

  it("accepts a fine-grained PAT (empty scopes) with a warning", async () => {
    mocks.verifyConnection.mockResolvedValue({ login: "octocat", scopes: [] });

    const res = await PUT(putRequest(FINE_GRAINED_PAT));

    expect(res.status).toBe(200);
    expect(mocks.userUpdate).toHaveBeenCalledTimes(1);
  });

  it("AUTH-001: returns 401 when unauthenticated and never verifies the token", async () => {
    mocks.auth.mockResolvedValue(null);

    const res = await PUT(putRequest(CLASSIC_PAT));

    expect(res.status).toBe(401);
    expect(mocks.verifyConnection).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});

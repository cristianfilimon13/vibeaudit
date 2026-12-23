import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A stored GitHub OAuth token the fork cannot read: the old `v1:` form, a
// cleartext token, or a `v2:` token sealed under an AUTH_SECRET that has since
// rotated. The routes run the real reconcile, the real user-token read and the
// real decrypt. The GET answers 200 with `githubAccount: "reauth_required"` and
// the sync answers 409 `github_reauth_required`. Neither calls GitHub nor
// writes, and the token reaches neither the response nor the log.

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

const mockAccountFindUnique = vi.hoisted(() => vi.fn());
const mockInstallationFindMany = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    account: {
      findUnique: (...args: unknown[]) => mockAccountFindUnique(...args),
    },
    githubInstallation: {
      findMany: (...args: unknown[]) => mockInstallationFindMany(...args),
    },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

const mockCreateUserOctokit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/client", () => ({
  createUserOctokit: (...args: unknown[]) => mockCreateUserOctokit(...args),
}));
vi.mock("@/lib/notifications/send-source-disconnected-email", () => ({
  sendSourceDisconnectedEmail: vi.fn(),
}));

const mockIsGithubAppEnabled = vi.hoisted(() => vi.fn());
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  isGithubAppEnabled: mockIsGithubAppEnabled,
}));

const mockLog = vi.hoisted(() => ({
  apiCall: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({ log: mockLog }));

import { GET } from "@/app/api/integrations/github/installations/route";
import { POST } from "@/app/api/integrations/github/installations/sync/route";
import { encryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";

const AUTH_SECRET = "current-auth-secret-value-for-hkdf-derivation";
const ROTATED_AUTH_SECRET = "earlier-auth-secret-value-for-hkdf-derivation";
const ORIGINAL_AUTH_SECRET = process.env.AUTH_SECRET;
const PLAINTEXT = "gho_UnreadableTokenPlaintext0123456789";
const V1_PAYLOAD = "9f2c4e1ab37d".repeat(6);

type StoredToken = { stored: string; secrets: string[] };

const UNREADABLE_TOKENS: [string, () => StoredToken][] = [
  ["the old v1: form", () => ({ stored: `v1:${V1_PAYLOAD}`, secrets: [V1_PAYLOAD] })],
  ["a cleartext token", () => ({ stored: PLAINTEXT, secrets: [PLAINTEXT] })],
  [
    "a v2: token sealed under a rotated AUTH_SECRET",
    () => {
      process.env.AUTH_SECRET = ROTATED_AUTH_SECRET;
      const stored = encryptOAuthToken(PLAINTEXT);
      process.env.AUTH_SECRET = AUTH_SECRET;
      return { stored, secrets: [PLAINTEXT, stored.slice("v2:".length)] };
    },
  ],
];

function githubAccount(accessToken: string) {
  return {
    id: "account-1",
    access_token: accessToken,
    refresh_token: null,
    expires_at: null,
  };
}

function expectTokenKeptOut(body: string, token: StoredToken) {
  const logged = JSON.stringify(Object.values(mockLog).map((method) => method.mock.calls));
  for (const secret of [token.stored, ...token.secrets]) {
    expect(body).not.toContain(secret);
    expect(logged).not.toContain(secret);
  }
}

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUTH_SECRET = AUTH_SECRET;
  vi.stubGlobal("fetch", fetchMock);
  mockAuth.mockResolvedValue({ user: { id: "user-1" } });
  mockIsGithubAppEnabled.mockReturnValue(true);
  // No local rows, so GET reconciles too.
  mockInstallationFindMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (ORIGINAL_AUTH_SECRET === undefined) {
    delete process.env.AUTH_SECRET;
  } else {
    process.env.AUTH_SECRET = ORIGINAL_AUTH_SECRET;
  }
});

describe("GitHub installations with an OAuth token the fork cannot read", () => {
  describe("GET /installations (lazy reconcile)", () => {
    it.each(UNREADABLE_TOKENS)(
      "answers 200 with githubAccount reauth_required for %s and keeps the token out",
      async (_kind, readToken) => {
        const token = readToken();
        mockAccountFindUnique.mockResolvedValue(githubAccount(token.stored));

        const response = await GET();
        const body = await response.text();

        expect(response.status).toBe(200);
        expect(JSON.parse(body)).toEqual({
          installations: [],
          githubAccount: "reauth_required",
          skippedOwnedByOther: 0,
        });
        expect(mockAccountFindUnique).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { userId_provider: { userId: "user-1", provider: "github" } },
          })
        );
        expect(mockCreateUserOctokit).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockTransaction).not.toHaveBeenCalled();
        expect(mockLog.error).not.toHaveBeenCalled();
        expectTokenKeptOut(body, token);
      }
    );
  });

  describe("POST /installations/sync", () => {
    it.each(UNREADABLE_TOKENS)(
      "answers 409 github_reauth_required for %s and keeps the token out",
      async (_kind, readToken) => {
        const token = readToken();
        mockAccountFindUnique.mockResolvedValue(githubAccount(token.stored));

        const response = await POST();
        const body = await response.text();

        expect(response.status).toBe(409);
        expect(JSON.parse(body)).toEqual({ error: "github_reauth_required" });
        expect(mockCreateUserOctokit).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockTransaction).not.toHaveBeenCalled();
        expect(mockLog.error).not.toHaveBeenCalled();
        expectTokenKeptOut(body, token);
      }
    );
  });

  it("still reads a v2: token sealed under the current AUTH_SECRET", async () => {
    mockAccountFindUnique.mockResolvedValue(githubAccount(encryptOAuthToken(PLAINTEXT)));
    mockCreateUserOctokit.mockReturnValue({ paginate: vi.fn().mockResolvedValue([]) });
    const tx = {
      githubInstallation: { findMany: vi.fn().mockResolvedValue([]) },
    };
    mockTransaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));

    const response = await POST();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ installations: [], skippedOwnedByOther: 0 });
    expect(mockCreateUserOctokit).toHaveBeenCalledWith(PLAINTEXT);
  });
});

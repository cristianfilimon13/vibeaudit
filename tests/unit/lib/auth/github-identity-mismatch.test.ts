/**
 * One GitHub identity per user, and the token write of every GitHub sign-in.
 *
 * The `signIn` callback refuses to link a second GitHub identity to a signed-in
 * user before NextAuth reaches the adapter. `events.signIn` stores the fresh
 * tokens of a GitHub sign-in on the Account it already has.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GithubUnavailableError } from "@/lib/github/fetch-deadline";

interface OAuthAccountArgs {
  provider?: string;
  type?: string;
  providerAccountId?: string;
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  token_type?: string;
  scope?: string;
}

interface SignInArgs {
  account?: OAuthAccountArgs | null;
  profile?: { email?: string | null } | null;
  user: { id?: string; email?: string | null };
}

interface CapturedAuthConfig {
  callbacks?: {
    signIn?: (args: SignInArgs) => Promise<boolean | string>;
  };
  events?: {
    signIn?: (args: SignInArgs) => Promise<void>;
  };
}

type OAuthContext = typeof import("@/lib/auth/oauth-bootstrap-context");
type AccountLookup = {
  where: {
    provider_providerAccountId?: { provider: string; providerAccountId: string };
    userId_provider?: { userId: string; provider: string };
  };
};

const captured = vi.hoisted(() => ({
  config: null as CapturedAuthConfig | null,
}));
const mocks = vi.hoisted(() => ({
  cookieSet: vi.fn(),
  auth: vi.fn(),
  findAccount: vi.fn(),
  findUser: vi.fn(),
  isSignupOpen: vi.fn(),
  logAuth: vi.fn(),
  logError: vi.fn(),
  persistGithubSignInTokens: vi.fn(),
}));

vi.mock("next-auth", () => ({
  default: (config: CapturedAuthConfig) => {
    captured.config = config;
    return { handlers: {}, auth: mocks.auth, signIn: vi.fn(), signOut: vi.fn() };
  },
  // src/lib/auth/login-attempts.ts extends it at import.
  CredentialsSignin: class extends Error {},
}));

vi.mock("@auth/prisma-adapter", () => ({
  PrismaAdapter: () => ({}),
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ set: mocks.cookieSet })),
}));

vi.mock("next-auth/providers/github", () => ({
  default: (options: Record<string, unknown>) => ({ id: "github", options }),
}));

vi.mock("next-auth/providers/credentials", () => ({
  default: (options: Record<string, unknown>) => ({ id: "credentials", options }),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: mocks.findUser },
    account: { findUnique: mocks.findAccount },
  },
}));

vi.mock("@/lib/auth/bootstrap-user", () => ({
  isSignupOpen: mocks.isSignupOpen,
  createUserWithBootstrap: vi.fn(),
}));

vi.mock("@/lib/github/user-token-store", () => ({
  persistGithubSignInTokens: mocks.persistGithubSignInTokens,
}));

vi.mock("@/lib/logger", () => ({
  log: { auth: mocks.logAuth, info: vi.fn(), warn: vi.fn(), error: mocks.logError },
}));

const SIGNED_IN_USER = "user-signed-in";

function githubAccount(providerAccountId: string): OAuthAccountArgs {
  return {
    provider: "github",
    type: "oauth",
    providerAccountId,
    access_token: "gho_fresh",
    refresh_token: "ghr_fresh",
    expires_at: 1_900_000_000,
    token_type: "bearer",
    scope: "read:user,user:email",
  };
}

// The Account rows the two lookups find: by identity, and by user.
function accountsInDb(rows: {
  byIdentity?: Record<string, { id: string }>;
  byUser?: Record<string, { id: string }>;
}) {
  mocks.findAccount.mockImplementation(async ({ where }: AccountLookup) => {
    if (where.provider_providerAccountId) {
      return rows.byIdentity?.[where.provider_providerAccountId.providerAccountId] ?? null;
    }
    if (where.userId_provider) {
      return rows.byUser?.[where.userId_provider.userId] ?? null;
    }
    return null;
  });
}

// A signed-in user, the way the route wrapper hands one over: the linking
// session of a session cookie it checked against the user row.
let signedInUser: string | null = null;

function signedInAs(userId: string | null) {
  signedInUser = userId;
}

let oauthContext: OAuthContext;

beforeEach(async () => {
  vi.resetModules();
  captured.config = null;
  for (const mock of Object.values(mocks)) mock.mockReset();
  signedInUser = null;
  mocks.auth.mockResolvedValue(null);
  mocks.persistGithubSignInTokens.mockResolvedValue(undefined);
  process.env.GITHUB_APP_CLIENT_ID = "github-client";
  process.env.GITHUB_APP_CLIENT_SECRET = "github-secret";
  await import("@/lib/auth");
  oauthContext = await import("@/lib/auth/oauth-bootstrap-context");
});

// The signIn callback runs inside the route wrapper's context in production.
async function signInInContext(args: SignInArgs) {
  return oauthContext.runWithOAuthBootstrapContext(async () => {
    if (signedInUser) {
      oauthContext.setLinkingSession({ userId: signedInUser, sessionVersion: 0 });
    }
    const result = await captured.config?.callbacks?.signIn?.(args);
    return { result, pending: oauthContext.takePendingOAuthAccount() };
  });
}

describe("signIn callback: one GitHub identity per user", () => {
  it.each([
    ["open", true],
    ["closed", false],
  ])(
    "refuses a second GitHub identity for a signed-in user (registration %s)",
    async (_label, signupOpen) => {
      accountsInDb({ byUser: { [SIGNED_IN_USER]: { id: "account-old-identity" } } });
      signedInAs(SIGNED_IN_USER);
      mocks.isSignupOpen.mockResolvedValue(signupOpen);

      const { result, pending } = await signInInContext({
        account: githubAccount("gh-new-identity"),
        profile: { email: "user@example.com" },
        user: {},
      });

      expect(result).toBe("/auth/error?reason=github_identity_mismatch");
      expect(mocks.findAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId_provider: { userId: SIGNED_IN_USER, provider: "github" } },
        })
      );
      expect(pending).toBeNull();
      expect(mocks.cookieSet).not.toHaveBeenCalled();
      expect(mocks.logAuth).toHaveBeenCalledWith("oauth_link_refused", {
        provider: "github",
        reason: "github_identity_mismatch",
        stage: "preflight",
        userId: SIGNED_IN_USER,
      });
    }
  );

  it("lets the same identity reconnect (same providerAccountId)", async () => {
    accountsInDb({
      byIdentity: { "gh-same-identity": { id: "account-1" } },
      byUser: { [SIGNED_IN_USER]: { id: "account-1" } },
    });
    signedInAs(SIGNED_IN_USER);

    const { result } = await signInInContext({
      account: githubAccount("gh-same-identity"),
      profile: { email: "user@example.com" },
      user: {},
    });

    expect(result).toBe(true);
    expect(mocks.cookieSet).toHaveBeenCalledWith(
      expect.objectContaining({ value: "github" })
    );
  });

  it("lets a signed-in user without a GitHub account connect one", async () => {
    accountsInDb({});
    signedInAs(SIGNED_IN_USER);
    mocks.isSignupOpen.mockResolvedValue(false);

    const { result, pending } = await signInInContext({
      account: githubAccount("gh-first-identity"),
      profile: { email: "user@example.com" },
      user: {},
    });

    expect(result).toBe(true);
    // NextAuth links the account to the signed-in user.
    expect(pending).toBeNull();
  });

  it("reads the signed-in user from the linking session, never from the session cookie", async () => {
    accountsInDb({ byUser: { [SIGNED_IN_USER]: { id: "account-old-identity" } } });
    // The cookie NextAuth would decode names the user; the route found it revoked.
    mocks.auth.mockResolvedValue({ user: { id: SIGNED_IN_USER } });
    mocks.findUser.mockResolvedValue({ id: SIGNED_IN_USER });
    mocks.isSignupOpen.mockResolvedValue(false);

    const { result } = await signInInContext({
      account: githubAccount("gh-new-identity"),
      profile: { email: "user@example.com" },
      user: {},
    });

    expect(result).toBe("/auth/error?reason=signup_closed");
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.findUser).not.toHaveBeenCalled();
  });

  it("does not look for a GitHub account of a signed-out visitor", async () => {
    accountsInDb({});
    signedInAs(null);
    mocks.isSignupOpen.mockResolvedValue(true);

    const { result, pending } = await signInInContext({
      account: githubAccount("gh-newcomer"),
      profile: { email: "user@example.com" },
      user: {},
    });

    expect(result).toBe(true);
    expect(pending?.providerAccountId).toBe("gh-newcomer");
    expect(mocks.findAccount).toHaveBeenCalledTimes(1);
  });
});

describe("events.signIn: the tokens of a GitHub sign-in", () => {
  it("stores the fresh GitHub tokens on the user's Account", async () => {
    await captured.config?.events?.signIn?.({
      user: { id: SIGNED_IN_USER },
      account: githubAccount("gh-identity"),
    });

    expect(mocks.persistGithubSignInTokens).toHaveBeenCalledExactlyOnceWith({
      userId: SIGNED_IN_USER,
      providerAccountId: "gh-identity",
      access_token: "gho_fresh",
      refresh_token: "ghr_fresh",
      expires_at: 1_900_000_000,
    });
    expect(mocks.logAuth).toHaveBeenCalledWith("sign_in", { userId: SIGNED_IN_USER });
  });

  // Auth.js catches event errors and prints them with console.error only. A
  // "Reconnect GitHub" that kept the stale pair must reach the app log.
  it("logs a failed token write through log.error, with no token value, and rethrows it", async () => {
    const failure = new GithubUnavailableError("The GitHub token lock did not come within 15 s");
    mocks.persistGithubSignInTokens.mockRejectedValue(failure);

    await expect(
      captured.config?.events?.signIn?.({
        user: { id: SIGNED_IN_USER },
        account: githubAccount("gh-identity"),
      })
    ).rejects.toBe(failure);

    expect(mocks.logError).toHaveBeenCalledExactlyOnceWith(
      "github_sign_in_tokens_failed",
      expect.objectContaining({
        userId: SIGNED_IN_USER,
        errorName: "GithubUnavailableError",
        error: "The GitHub token lock did not come within 15 s",
      })
    );
    const logged = JSON.stringify(mocks.logError.mock.calls);
    expect(logged).not.toContain("gho_fresh");
    expect(logged).not.toContain("ghr_fresh");
  });

  it("stores nothing for a credentials sign-in", async () => {
    await captured.config?.events?.signIn?.({
      user: { id: SIGNED_IN_USER },
      account: { provider: "credentials", type: "credentials" },
    });

    expect(mocks.persistGithubSignInTokens).not.toHaveBeenCalled();
    expect(mocks.logAuth).toHaveBeenCalledWith("sign_in", { userId: SIGNED_IN_USER });
  });
});

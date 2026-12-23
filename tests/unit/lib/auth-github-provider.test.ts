import { beforeEach, describe, expect, it, vi } from "vitest";

interface ProviderConfig {
  id: string;
  options: Record<string, unknown>;
}

interface SignInArgs {
  account?: {
    provider?: string;
    type?: string;
    providerAccountId?: string;
    access_token?: string;
    refresh_token?: string;
    token_type?: string;
    scope?: string;
  } | null;
  profile?: { email?: string | null } | null;
  user: { email?: string | null };
}

interface CapturedAuthConfig {
  providers: ProviderConfig[];
  callbacks?: {
    signIn?: (args: SignInArgs) => Promise<boolean | string>;
  };
}

type OAuthContext = typeof import("@/lib/auth/oauth-bootstrap-context");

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
}));

vi.mock("next-auth", () => ({
  default: (config: CapturedAuthConfig) => {
    captured.config = config;
    return {
      handlers: {},
      auth: mocks.auth,
      signIn: vi.fn(),
      signOut: vi.fn(),
    };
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
  default: (options: Record<string, unknown>) => ({
    id: "credentials",
    options,
  }),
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

vi.mock("@/lib/logger", () => ({
  log: { auth: mocks.logAuth, info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const githubAccount = {
  provider: "github",
  type: "oauth",
  providerAccountId: "583231",
  access_token: "gho_access",
  refresh_token: "ghr_refresh",
  token_type: "bearer",
  scope: "read:user,user:email",
};

let oauthContext: OAuthContext;

beforeEach(async () => {
  vi.resetModules();
  captured.config = null;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.auth.mockResolvedValue(null);
  process.env.GITHUB_APP_CLIENT_ID = "github-client";
  process.env.GITHUB_APP_CLIENT_SECRET = "github-secret";
  await import("@/lib/auth");
  // The same module instance @/lib/auth just loaded (resetModules gives each
  // test a fresh one).
  oauthContext = await import("@/lib/auth/oauth-bootstrap-context");
});

// The signIn callback runs inside the route wrapper's context in production.
// `signedInUserId`: the linking session the wrapper sets for a session cookie
// it checked against the user row.
async function signInInContext(args: SignInArgs, signedInUserId?: string) {
  return oauthContext.runWithOAuthBootstrapContext(async () => {
    if (signedInUserId) {
      oauthContext.setLinkingSession({ userId: signedInUserId, sessionVersion: 0 });
    }
    const result = await captured.config?.callbacks?.signIn?.(args);
    return { result, pending: oauthContext.takePendingOAuthAccount() };
  });
}

describe("GitHub Auth provider", () => {
  it("registers only GitHub and credentials, with email account linking disabled", () => {
    const providers = captured.config?.providers ?? [];
    const github = providers.find((provider) => provider.id === "github");

    expect(providers.map((provider) => provider.id)).toEqual([
      "github",
      "credentials",
    ]);
    expect(github?.options).toMatchObject({
      allowDangerousEmailAccountLinking: false,
      authorization: { params: { scope: "read:user user:email" } },
    });
  });

  it("blocks GitHub sign-in when no email is available", async () => {
    const { result } = await signInInContext({
      account: githubAccount,
      profile: {},
      user: {},
    });

    expect(result).toBe("/auth/error?reason=no_email");
    expect(mocks.cookieSet).not.toHaveBeenCalled();
    expect(mocks.findAccount).not.toHaveBeenCalled();
  });

  it("allows non-GitHub sign-in without the OAuth preflight", async () => {
    const { result } = await signInInContext({
      account: { provider: "credentials", type: "credentials" },
      user: { email: "user@example.com" },
    });

    expect(result).toBe(true);
    expect(mocks.findAccount).not.toHaveBeenCalled();
    expect(mocks.isSignupOpen).not.toHaveBeenCalled();
    expect(mocks.cookieSet).toHaveBeenCalledWith(
      expect.objectContaining({ value: "credentials" })
    );
  });
});

describe("signIn preflight for OAuth accounts", () => {
  it("signs in a linked GitHub account even with registration closed", async () => {
    mocks.findAccount.mockResolvedValue({ id: "account-1" });
    mocks.isSignupOpen.mockResolvedValue(false);

    const { result, pending } = await signInInContext({
      account: githubAccount,
      profile: { email: "user@example.com" },
      user: {},
    });

    expect(result).toBe(true);
    expect(mocks.findAccount).toHaveBeenCalledWith({
      where: {
        provider_providerAccountId: {
          provider: "github",
          providerAccountId: "583231",
        },
      },
      select: { id: true },
    });
    expect(mocks.isSignupOpen).not.toHaveBeenCalled();
    expect(pending).toBeNull();
    expect(mocks.cookieSet).toHaveBeenCalledWith(
      expect.objectContaining({ value: "github" })
    );
  });

  it("hands a new account to the adapter while registration is open", async () => {
    mocks.findAccount.mockResolvedValue(null);
    mocks.isSignupOpen.mockResolvedValue(true);

    const { result, pending } = await signInInContext({
      account: githubAccount,
      profile: { email: "user@example.com" },
      user: {},
    });

    expect(result).toBe(true);
    expect(pending).toEqual({
      type: "oauth",
      provider: "github",
      providerAccountId: "583231",
      access_token: "gho_access",
      refresh_token: "ghr_refresh",
      token_type: "bearer",
      scope: "read:user,user:email",
      expires_at: null,
    });
    expect(mocks.cookieSet).toHaveBeenCalledWith(
      expect.objectContaining({ value: "github" })
    );
  });

  it("redirects a new account to signup_closed when registration is closed", async () => {
    mocks.findAccount.mockResolvedValue(null);
    mocks.isSignupOpen.mockResolvedValue(false);

    const { result, pending } = await signInInContext({
      account: githubAccount,
      profile: { email: "user@example.com" },
      user: {},
    });

    expect(result).toBe("/auth/error?reason=signup_closed");
    expect(pending).toBeNull();
    expect(mocks.cookieSet).not.toHaveBeenCalled();
    expect(mocks.logAuth).toHaveBeenCalledWith("oauth_signup_refused", {
      provider: "github",
      reason: "signup_closed",
      stage: "preflight",
    });
  });

  it("lets a signed-in user connect GitHub with registration closed, with no pending account", async () => {
    mocks.findAccount.mockResolvedValue(null);
    mocks.isSignupOpen.mockResolvedValue(false);

    const { result, pending } = await signInInContext(
      {
        account: githubAccount,
        profile: { email: "user@example.com" },
        user: {},
      },
      "user-admin"
    );

    expect(result).toBe(true);
    // NextAuth links the account to the signed-in user; createUser would fail
    // closed.
    expect(pending).toBeNull();
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it("treats a session cookie without a linking session as signed out", async () => {
    mocks.findAccount.mockResolvedValue(null);
    mocks.isSignupOpen.mockResolvedValue(false);
    // The cookie NextAuth would decode still names a user; the route wrapper
    // found it revoked and set no linking session.
    mocks.auth.mockResolvedValue({ user: { id: "user-revoked" } });
    mocks.findUser.mockResolvedValue({ id: "user-revoked" });

    const { result } = await signInInContext({
      account: githubAccount,
      profile: { email: "user@example.com" },
      user: {},
    });

    expect(result).toBe("/auth/error?reason=signup_closed");
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.findUser).not.toHaveBeenCalled();
  });

  it("throws for a new account outside the route wrapper (NextAuth denies the sign-in)", async () => {
    mocks.findAccount.mockResolvedValue(null);
    mocks.isSignupOpen.mockResolvedValue(true);

    await expect(
      captured.config?.callbacks?.signIn?.({
        account: githubAccount,
        profile: { email: "user@example.com" },
        user: {},
      })
    ).rejects.toThrow(/outside runWithOAuthBootstrapContext/);
  });
});

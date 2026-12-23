/**
 * The first account through GitHub OAuth, against
 * real Postgres.
 *
 * No tx-fixture: createUserWithBootstrap opens its own transaction, and the
 * races below need two of them running at once under the advisory lock. Each
 * test starts from an empty `users` table and leaves it empty.
 *
 * Two levels:
 * - the adapter NextAuth is configured with (`encryptingAdapter(PrismaAdapter)`
 *   from src/lib/auth.ts), called directly inside the request context;
 * - full GitHub callbacks through the real /api/auth route and the real
 *   NextAuth, with only GitHub's token and user endpoints stubbed on `fetch`.
 */
import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import type { NextAuthConfig } from "next-auth";
import type { Adapter, AdapterUser } from "next-auth/adapters";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { createUserWithBootstrap } from "@/lib/auth/bootstrap-user";
import {
  getOAuthRefusal,
  runWithOAuthBootstrapContext,
  setPendingOAuthAccount,
  takePendingOAuthAccount,
} from "@/lib/auth/oauth-bootstrap-context";
import { decryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import { dbClient } from "../setup";

const hooks = vi.hoisted(() => ({
  config: null as NextAuthConfig | null,
  // Runs inside the signIn callback, after the preflight: a test parks a
  // sign-in there to let something else happen before createUser.
  afterPreflight: null as null | (() => Promise<void>),
  failNextEncryption: false,
  // The cookie header of the GitHub callback in flight, for `auth()`.
  requestCookie: null as string | null,
}));

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The signIn callback writes the last-sign-in cookie through next/headers,
// which has no request scope outside Next.js.
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => {
    await hooks.afterPreflight?.();
    return { set: vi.fn(), get: vi.fn() };
  }),
}));

// next-auth's Next.js entry cannot load under vitest's Node resolution (it
// imports `next/server` without an extension). Its handlers are a thin shim over
// @auth/core, rebuilt here the way next-auth/index.js does it: setEnvDefaults,
// then `Auth(request, config)` (reqWithEnvURL is a no-op: AUTH_URL is the
// request origin). The callback logic, the adapter calls and the JWT are the
// real @auth/core. The config is kept for the direct tests.
vi.mock("next-auth", async () => {
  const { Auth, setEnvDefaults } = await import("@auth/core");
  const { CredentialsSignin } = await import("@auth/core/errors");
  return {
    CredentialsSignin,
    default: (config: NextAuthConfig) => {
      hooks.config = config;
      config.secret ??= process.env.AUTH_SECRET;
      config.basePath ||= "/api/auth";
      setEnvDefaults(process.env, config, true);
      const handler = (request: Request) => Auth(request, config);
      return {
        handlers: { GET: handler, POST: handler },
        // Reached only by the signIn preflight for an unknown account. Like
        // next-auth's auth(), it reads the session from the request's cookies,
        // through the real @auth/core; a callback without a session cookie
        // gets null. A call outside a GitHub callback fails loudly.
        auth: async () => {
          if (hooks.requestCookie === null) {
            throw new Error("auth() is not available in this test");
          }
          const session = await Auth(
            new Request(new URL(`${config.basePath}/session`, process.env.AUTH_URL), {
              headers: { cookie: hooks.requestCookie },
            }),
            config
          );
          return session.json();
        },
        signIn: vi.fn(),
        signOut: vi.fn(),
      };
    },
  };
});

// Real encryption, with one injectable failure: createUserWithBootstrap
// encrypts the access token after the User INSERT and before the Account
// INSERT, so a throw here lands exactly between the two.
vi.mock("@/lib/crypto/oauth-token-encryption", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/crypto/oauth-token-encryption")>();
  return {
    ...actual,
    encryptOAuthToken: (plaintext: string) => {
      if (hooks.failNextEncryption) {
        hooks.failNextEncryption = false;
        throw new Error("injected failure between the User and Account INSERTs");
      }
      return actual.encryptOAuthToken(plaintext);
    },
  };
});

const ORIGIN = "http://localhost:3135";
const EMAIL_DOMAIN = "@oauth-bootstrap.test";
const ENV_KEYS = [
  "ALLOW_SIGNUP",
  "AUTH_URL",
  "AUTH_SECRET",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

type RouteHandler = (request: NextRequest) => Promise<Response>;
let routeGET: RouteHandler;
let routePOST: RouteHandler;
let adapter: Adapter;
let signInCallback: NonNullable<NonNullable<NextAuthConfig["callbacks"]>["signIn"]>;

function email(local: string): string {
  return `${local}${EMAIL_DOMAIN}`;
}

function githubAccount(providerAccountId: string) {
  return {
    type: "oauth",
    provider: "github",
    providerAccountId,
    access_token: `gho_${providerAccountId}`,
    refresh_token: `ghr_${providerAccountId}`,
    token_type: "bearer",
    scope: "read:user,user:email",
    expires_at: null,
  };
}

// What NextAuth hands createUser: the GitHub profile with a random id.
function githubProfile(local: string): AdapterUser {
  return {
    id: crypto.randomUUID(),
    email: email(local),
    name: local,
    image: `https://avatars.githubusercontent.com/${local}`,
    emailVerified: null,
    role: "USER",
  };
}

type OAuthSignUpOutcome =
  | { created: AdapterUser; error: null; refusal: string | null }
  | { created: null; error: unknown; refusal: string | null };

// The callback-then-adapter sequence of one OAuth request, in its own context.
function oauthSignUp(local: string, providerAccountId: string) {
  return runWithOAuthBootstrapContext(async (): Promise<OAuthSignUpOutcome> => {
    setPendingOAuthAccount(githubAccount(providerAccountId));
    return Promise.resolve(adapter.createUser!(githubProfile(local))).then(
      (created) => ({ created, error: null, refusal: getOAuthRefusal() }),
      (error: unknown) => ({ created: null, error, refusal: getOAuthRefusal() })
    );
  });
}

async function domainCounts() {
  const [users, accounts] = await Promise.all([
    dbClient.user.count({ where: { email: { endsWith: EMAIL_DOMAIN } } }),
    dbClient.account.count({
      where: { user: { email: { endsWith: EMAIL_DOMAIN } } },
    }),
  ]);
  return { users, accounts };
}

// ---- GitHub stub for the full callbacks -----------------------------------

type GithubUser = { id: number; login: string; name: string; email: string };
const githubUsersByCode = new Map<string, GithubUser>();
const githubUsersByToken = new Map<string, GithubUser>();
// Sign-ins per GitHub user: each code exchange mints a new token pair.
const githubExchangesByUser = new Map<number, number>();
// An App with "Expire user authorization tokens" on: 8 h access, 6 months refresh.
const ACCESS_TOKEN_TTL_SECONDS = 28_800;

async function githubFetch(input: RequestInfo | URL, init?: RequestInit) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.href === "https://github.com/login/oauth/access_token") {
    const body = new URLSearchParams(await request.text());
    const user = githubUsersByCode.get(body.get("code") ?? "");
    if (!user) return Response.json({ error: "bad_verification_code" }, { status: 400 });
    const exchange = (githubExchangesByUser.get(user.id) ?? 0) + 1;
    githubExchangesByUser.set(user.id, exchange);
    const accessToken = `gho_flow_${user.id}_${exchange}`;
    githubUsersByToken.set(accessToken, user);
    return Response.json({
      access_token: accessToken,
      refresh_token: `ghr_flow_${user.id}_${exchange}`,
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token_expires_in: 15_897_600,
      token_type: "bearer",
      scope: "read:user,user:email",
    });
  }
  if (url.href === "https://api.github.com/user") {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
    const user = githubUsersByToken.get(token ?? "");
    if (!user) return Response.json({ message: "Bad credentials" }, { status: 401 });
    return Response.json({
      id: user.id,
      login: user.login,
      name: user.name,
      email: user.email,
      avatar_url: `https://avatars.githubusercontent.com/u/${user.id}`,
    });
  }
  throw new Error(`unexpected fetch in test: ${url.href}`);
}

type CookieJar = Map<string, string>;

function keepCookies(jar: CookieJar, response: Response) {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (value === "" || /max-age=0/i.test(cookie)) jar.delete(name);
    else jar.set(name, value);
  }
}

function cookieHeader(jar: CookieJar): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

// A browser signing in with GitHub: CSRF token, sign-in POST (sets the PKCE
// cookie), then GitHub's redirect back to the callback. `session`: the cookies
// of a browser that is already signed in (Settings → Connected accounts).
async function githubSignIn(user: GithubUser, session?: CookieJar) {
  const jar: CookieJar = new Map(session);

  const csrf = await routeGET(new NextRequest(`${ORIGIN}/api/auth/csrf`));
  keepCookies(jar, csrf);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };

  const signIn = await routePOST(
    new NextRequest(`${ORIGIN}/api/auth/signin/github`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({ csrfToken, callbackUrl: `${ORIGIN}/dashboard` }),
    })
  );
  keepCookies(jar, signIn);
  const authorize = new URL(signIn.headers.get("location") ?? "");
  expect(authorize.origin + authorize.pathname).toBe(
    "https://github.com/login/oauth/authorize"
  );

  const code = `code-${user.id}-${crypto.randomUUID()}`;
  githubUsersByCode.set(code, user);
  const callbackUrl = new URL(`${ORIGIN}/api/auth/callback/github`);
  callbackUrl.searchParams.set("code", code);
  const state = authorize.searchParams.get("state");
  if (state) callbackUrl.searchParams.set("state", state);

  hooks.requestCookie = cookieHeader(jar);
  const response = await routeGET(
    new NextRequest(callbackUrl, { headers: { cookie: cookieHeader(jar) } })
  ).finally(() => {
    hooks.requestCookie = null;
  });
  keepCookies(jar, response);
  return { response, jar };
}

// A browser signing in with email + password through the credentials callback.
async function passwordSignIn(emailAddress: string, password: string) {
  const jar: CookieJar = new Map();

  const csrf = await routeGET(new NextRequest(`${ORIGIN}/api/auth/csrf`));
  keepCookies(jar, csrf);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };

  const response = await routePOST(
    new NextRequest(`${ORIGIN}/api/auth/callback/credentials`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({
        csrfToken,
        email: emailAddress,
        password,
        callbackUrl: `${ORIGIN}/dashboard`,
      }),
    })
  );
  keepCookies(jar, response);
  return { response, jar };
}

async function sessionFor(jar: CookieJar) {
  const response = await routeGET(
    new NextRequest(`${ORIGIN}/api/auth/session`, {
      headers: { cookie: cookieHeader(jar) },
    })
  );
  return (await response.json()) as {
    user?: { email?: string; role?: string; isSuperAdmin?: boolean };
  } | null;
}

// Auth.js stores `expires_at` in epoch seconds: now + `expires_in`.
function expectExpiresInEightHours(expiresAt: number | null) {
  const now = Math.floor(Date.now() / 1000);
  expect(expiresAt).toBeGreaterThan(now + ACCESS_TOKEN_TTL_SECONDS - 120);
  expect(expiresAt).toBeLessThanOrEqual(now + ACCESS_TOKEN_TTL_SECONDS);
}

function githubUser(id: number, local: string): GithubUser {
  return { id, login: local, name: local, email: email(local) };
}

// Parks every sign-in that reaches the point after its preflight until
// `release()` is called.
function holdAfterPreflight() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrivals = 0;
  const arrived: Array<() => void> = [];
  hooks.afterPreflight = async () => {
    arrivals += 1;
    arrived.splice(0).forEach((notify) => notify());
    await gate;
  };
  const waitForArrivals = (count: number) =>
    new Promise<void>((resolve) => {
      const check = () => (arrivals >= count ? resolve() : arrived.push(check));
      check();
    });
  return { release, waitForArrivals };
}

// ---------------------------------------------------------------------------

describe.sequential("GitHub OAuth first-account bootstrap (real Postgres)", () => {
  beforeAll(async () => {
    process.env.AUTH_URL = ORIGIN;
    process.env.AUTH_SECRET ??= "db-test-auth-secret-at-least-32-characters";
    process.env.GITHUB_APP_CLIENT_ID = "github-client";
    process.env.GITHUB_APP_CLIENT_SECRET = "github-secret";
    vi.stubGlobal("fetch", vi.fn(githubFetch));

    const route = await import("@/app/api/auth/[...nextauth]/route");
    routeGET = route.GET;
    routePOST = route.POST;
    // src/lib/auth.ts read them at import time to register GitHub. Left set,
    // validateEnv() would demand the rest of the GITHUB_APP_* group.
    delete process.env.GITHUB_APP_CLIENT_ID;
    delete process.env.GITHUB_APP_CLIENT_SECRET;
    const config = hooks.config;
    if (!config?.adapter || !config.callbacks?.signIn) {
      throw new Error("NextAuth was not configured with an adapter and a signIn callback");
    }
    adapter = config.adapter;
    signInCallback = config.callbacks.signIn;
  });

  beforeEach(async () => {
    // The first-account rule depends on the table being empty.
    expect(await dbClient.user.count()).toBe(0);
    delete process.env.ALLOW_SIGNUP;
    hooks.afterPreflight = null;
    hooks.failNextEncryption = false;
    githubExchangesByUser.clear();
    vi.mocked(log.auth).mockClear();
  });

  afterEach(async () => {
    hooks.afterPreflight = null;
    // Accounts cascade with their user.
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    await prisma.$disconnect();
  });

  describe("the adapter, called directly", () => {
    it("lets one of two parallel OAuth sign-ups become ADMIN and refuses the other with signup_closed", async () => {
      process.env.ALLOW_SIGNUP = "false";

      const outcomes = await Promise.all([
        oauthSignUp("first", "gh-race-1"),
        oauthSignUp("second", "gh-race-2"),
      ]);

      const created = outcomes.filter((outcome) => outcome.created);
      const refused = outcomes.filter((outcome) => outcome.error);
      expect(created).toHaveLength(1);
      expect(created[0]?.created).toMatchObject({ role: "ADMIN", isSuperAdmin: true });
      expect(created[0]?.created?.emailVerified).toBeInstanceOf(Date);
      expect(created[0]?.refusal).toBeNull();
      expect(refused).toHaveLength(1);
      expect(refused[0]?.refusal).toBe("signup_closed");
      expect((refused[0]?.error as Error).message).toMatch(/SIGNUP_CLOSED/);

      expect(await dbClient.user.count()).toBe(1);
      const accounts = await dbClient.account.findMany();
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.userId).toBe(created[0]?.created?.id);
    });

    it("makes exactly one ADMIN when an OAuth sign-up races a credentials registration", async () => {
      process.env.ALLOW_SIGNUP = "false";

      for (let round = 0; round < 5; round += 1) {
        const [oauth, credentials] = await Promise.all([
          oauthSignUp(`oauth-${round}`, `gh-mixed-${round}`),
          createUserWithBootstrap({
            email: email(`password-${round}`),
            name: "Password",
            passwordHash: "bcrypt-hash",
          }),
        ]);

        const admins = await dbClient.user.findMany({
          select: { role: true, isSuperAdmin: true, password: true },
        });
        expect(admins).toHaveLength(1);
        expect(admins[0]).toMatchObject({ role: "ADMIN", isSuperAdmin: true });
        // Exactly one side won, and the loser left nothing behind.
        expect(Boolean(oauth.created) !== credentials.ok).toBe(true);
        if (oauth.created) {
          expect(credentials).toEqual({ ok: false, reason: "SIGNUP_CLOSED" });
          expect(await dbClient.account.count()).toBe(1);
        } else {
          expect(oauth.refusal).toBe("signup_closed");
          expect(admins[0]?.password).toBe("bcrypt-hash");
          expect(await dbClient.account.count()).toBe(0);
        }

        await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
      }
    });

    it("leaves no row when the transaction fails between the User and the Account INSERT", async () => {
      process.env.ALLOW_SIGNUP = "false";
      hooks.failNextEncryption = true;

      const outcome = await oauthSignUp("halfway", "gh-halfway");

      expect((outcome.error as Error).message).toMatch(/injected failure/);
      expect(outcome.refusal).toBeNull();
      expect(hooks.failNextEncryption).toBe(false); // the failure was reached
      expect(await dbClient.user.count()).toBe(0);
      expect(await dbClient.account.count()).toBe(0);

      // Nothing was consumed: the instance is still empty, so a retry becomes
      // the admin.
      const retry = await oauthSignUp("halfway", "gh-halfway");
      expect(retry.created).toMatchObject({ role: "ADMIN" });
    });

    it("keeps one Account when linkAccount runs after createUser, twice", async () => {
      const outcome = await oauthSignUp("linked", "gh-linked");
      const userId = outcome.created!.id;

      for (let call = 0; call < 2; call += 1) {
        await adapter.linkAccount!({
          ...githubAccount("gh-linked"),
          type: "oauth",
          userId,
        });
      }

      const accounts = await dbClient.account.findMany({
        where: { provider: "github", providerAccountId: "gh-linked" },
      });
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.userId).toBe(userId);
      expect(decryptOAuthToken(accounts[0]!.access_token!)).toBe("gho_gh-linked");
      expect(accounts[0]?.refresh_token).toMatch(/^v2:/);
      expect(decryptOAuthToken(accounts[0]!.refresh_token!)).toBe("ghr_gh-linked");
      expect(accounts[0]?.id_token).toBeNull();
    });

    it("refuses a second GitHub identity for the same user with github_identity_mismatch, keeping the first", async () => {
      const outcome = await oauthSignUp("one-identity", "gh-first-identity");
      const userId = outcome.created!.id;

      const refused = await runWithOAuthBootstrapContext(async () => {
        const error = await Promise.resolve(
          adapter.linkAccount!({
            ...githubAccount("gh-second-identity"),
            type: "oauth",
            userId,
          })
        ).then(
          () => null,
          (thrown: unknown) => thrown
        );
        return { error, refusal: getOAuthRefusal() };
      });

      expect(refused.error).toMatchObject({ code: "P2002" });
      expect(refused.refusal).toBe("github_identity_mismatch");
      const accounts = await dbClient.account.findMany({ where: { userId } });
      expect(accounts.map((account) => account.providerAccountId)).toEqual([
        "gh-first-identity",
      ]);
    });

    it("refuses to link an existing pair to another user", async () => {
      const owner = (await oauthSignUp("owner", "gh-owned")).created!;
      const other = await dbClient.user.create({
        data: { email: email("other"), name: "Other", emailVerified: new Date() },
      });

      await expect(
        adapter.linkAccount!({
          ...githubAccount("gh-owned"),
          type: "oauth",
          userId: other.id,
        })
      ).rejects.toThrow(/already linked to another user/);

      const account = await dbClient.account.findUniqueOrThrow({
        where: {
          provider_providerAccountId: { provider: "github", providerAccountId: "gh-owned" },
        },
      });
      expect(account.userId).toBe(owner.id);
    });

    it("signs an existing OAuth user in with registration closed, without createUser", async () => {
      const admin = (await oauthSignUp("returning", "gh-returning")).created!;
      expect(await dbClient.user.count()).toBe(1); // registration is now closed

      const signIn = await runWithOAuthBootstrapContext(async () => {
        const result = await signInCallback({
          user: githubProfile("returning"),
          account: { ...githubAccount("gh-returning"), type: "oauth" },
          profile: { email: email("returning") },
        });
        return { result, pending: takePendingOAuthAccount() };
      });

      expect(signIn.result).toBe(true);
      // No account was handed to createUser: if NextAuth called it, it would
      // fail closed.
      expect(signIn.pending).toBeNull();
      // NextAuth's next step finds the user by account, so it never calls
      // createUser.
      const byAccount = await adapter.getUserByAccount!({
        provider: "github",
        providerAccountId: "gh-returning",
      });
      expect(byAccount?.id).toBe(admin.id);
      expect(await dbClient.user.count()).toBe(1);
    });
  });

  describe("full GitHub callbacks through /api/auth", () => {
    it("makes the first GitHub sign-in the admin, with the rights in the first session", async () => {
      const { response, jar } = await githubSignIn(githubUser(1001, "first-admin"));

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(`${ORIGIN}/dashboard`);

      const session = await sessionFor(jar);
      expect(session?.user).toMatchObject({
        email: email("first-admin"),
        role: "ADMIN",
        isSuperAdmin: true,
      });

      const user = await dbClient.user.findUniqueOrThrow({
        where: { email: email("first-admin") },
        include: { accounts: true },
      });
      expect(user.emailVerified).toBeInstanceOf(Date);
      expect(user.accounts).toHaveLength(1);
      expect(user.accounts[0]?.providerAccountId).toBe("1001");
      expect(decryptOAuthToken(user.accounts[0]!.access_token!)).toBe("gho_flow_1001_1");
      expect(user.accounts[0]?.refresh_token).toMatch(/^v2:/);
      expect(decryptOAuthToken(user.accounts[0]!.refresh_token!)).toBe("ghr_flow_1001_1");
      expectExpiresInEightHours(user.accounts[0]!.expires_at);
      expect(user.accounts[0]?.id_token).toBeNull();
    });

    it("signs the same GitHub user in again with registration closed, without a new row, and stores the new tokens", async () => {
      const first = await githubSignIn(githubUser(1002, "returning-admin"));
      expect(first.response.headers.get("location")).toBe(`${ORIGIN}/dashboard`);
      vi.mocked(log.auth).mockClear();

      const { response, jar } = await githubSignIn(githubUser(1002, "returning-admin"));

      expect(response.headers.get("location")).toBe(`${ORIGIN}/dashboard`);
      expect((await sessionFor(jar))?.user?.role).toBe("ADMIN");
      expect(await domainCounts()).toEqual({ users: 1, accounts: 1 });
      const actions = vi.mocked(log.auth).mock.calls.map(([action]) => action);
      expect(actions).toContain("sign_in");
      expect(actions).not.toContain("bootstrap_user_created");
      expect(actions).not.toContain("bootstrap_user_refused");

      // Auth.js never updates an existing Account; events.signIn does.
      const account = await dbClient.account.findUniqueOrThrow({
        where: { provider_providerAccountId: { provider: "github", providerAccountId: "1002" } },
      });
      expect(decryptOAuthToken(account.access_token!)).toBe("gho_flow_1002_2");
      expect(decryptOAuthToken(account.refresh_token!)).toBe("ghr_flow_1002_2");
      expectExpiresInEightHours(account.expires_at);
      expect(account.id_token).toBeNull();
    });

    it("sends a signed-in user who brings a second GitHub identity to github_identity_mismatch", async () => {
      const first = await githubSignIn(githubUser(5001, "one-identity"));
      expect(first.response.headers.get("location")).toBe(`${ORIGIN}/dashboard`);

      const { response } = await githubSignIn(githubUser(5002, "other-identity"), first.jar);

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(
        `${ORIGIN}/auth/error?reason=github_identity_mismatch`
      );
      const accounts = await dbClient.account.findMany({
        where: { user: { email: email("one-identity") } },
      });
      expect(accounts.map((account) => account.providerAccountId)).toEqual(["5001"]);
      expect(decryptOAuthToken(accounts[0]!.access_token!)).toBe("gho_flow_5001_1");
    });

    it("sends a link to github_identity_mismatch when another identity was linked after its preflight", async () => {
      const created = await createUserWithBootstrap({
        email: email("raced-admin"),
        name: "Admin",
        passwordHash: await bcrypt.hash("admin-password", 4),
      });
      expect(created.ok).toBe(true);
      const signedIn = await passwordSignIn(email("raced-admin"), "admin-password");
      const held = holdAfterPreflight();

      const linking = githubSignIn(githubUser(6001, "late-identity"), signedIn.jar);
      await held.waitForArrivals(1); // the preflight saw no GitHub account
      // Another tab links a GitHub identity first.
      const userId = created.ok ? created.user.id : "";
      await dbClient.account.create({
        data: { userId, type: "oauth", provider: "github", providerAccountId: "6002" },
      });
      held.release();
      const { response } = await linking;

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/auth/error?reason=github_identity_mismatch");
      const accounts = await dbClient.account.findMany({ where: { userId } });
      expect(accounts.map((account) => account.providerAccountId)).toEqual(["6002"]);
    });

    it("links GitHub to a signed-in password user with registration closed, as one encrypted Account", async () => {
      const created = await createUserWithBootstrap({
        email: email("password-admin"),
        name: "Admin",
        passwordHash: await bcrypt.hash("admin-password", 4),
      });
      expect(created.ok).toBe(true);
      const signedIn = await passwordSignIn(email("password-admin"), "admin-password");
      expect((await sessionFor(signedIn.jar))?.user?.email).toBe(email("password-admin"));

      const { response } = await githubSignIn(
        githubUser(4001, "admin-on-github"),
        signedIn.jar
      );

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(`${ORIGIN}/dashboard`);
      expect(await domainCounts()).toEqual({ users: 1, accounts: 1 });
      const admin = await dbClient.user.findUniqueOrThrow({
        where: { email: email("password-admin") },
        include: { accounts: true },
      });
      expect(admin.accounts[0]?.providerAccountId).toBe("4001");
      expect(decryptOAuthToken(admin.accounts[0]!.access_token!)).toBe("gho_flow_4001_1");
      expect(decryptOAuthToken(admin.accounts[0]!.refresh_token!)).toBe("ghr_flow_4001_1");
      expectExpiresInEightHours(admin.accounts[0]!.expires_at);
      expect(admin.accounts[0]?.id_token).toBeNull();
    });

    it("sends the loser of two GitHub sign-ups that both passed the preflight to signup_closed", async () => {
      const held = holdAfterPreflight();

      const first = githubSignIn(githubUser(2001, "racer-a"));
      const second = githubSignIn(githubUser(2002, "racer-b"));
      await held.waitForArrivals(2); // both saw an empty instance
      held.release();
      const responses = await Promise.all([first, second]);

      const locations = responses.map(({ response }) => response.headers.get("location"));
      expect(locations.sort()).toEqual([
        "/auth/error?reason=signup_closed",
        `${ORIGIN}/dashboard`,
      ]);
      expect(responses.every(({ response }) => response.status === 302)).toBe(true);
      expect(await domainCounts()).toEqual({ users: 1, accounts: 1 });
      const admin = await dbClient.user.findFirstOrThrow();
      expect(admin).toMatchObject({ role: "ADMIN", isSuperAdmin: true });
    });

    it("sends a GitHub sign-up to signup_closed when a password registration took the admin seat after its preflight", async () => {
      const held = holdAfterPreflight();

      const github = githubSignIn(githubUser(3001, "late-github"));
      await held.waitForArrivals(1); // the preflight saw an empty instance
      const registered = await createUserWithBootstrap({
        email: email("early-password"),
        name: "Password",
        passwordHash: "bcrypt-hash",
      });
      held.release();
      const { response, jar } = await github;

      expect(registered.ok).toBe(true);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/auth/error?reason=signup_closed");
      expect(await sessionFor(jar)).toBeNull();
      expect(await domainCounts()).toEqual({ users: 1, accounts: 0 });
      expect(
        await dbClient.user.findUnique({ where: { email: email("late-github") } })
      ).toBeNull();
    });
  });
});

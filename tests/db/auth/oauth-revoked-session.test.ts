/**
 * A revoked session cookie on a GitHub callback, through the real /api/auth
 * route and the real @auth/core, against real Postgres.
 *
 * Auth.js decodes the session cookie of an OAuth callback by itself and links
 * the new identity to the cookie's user when that row exists. The route
 * checks the cookie against `User.sessionVersion` first: a revoked cookie
 * neither links an account nor gets a session for its user. A link checks the
 * version again under a row lock, and the token it issues keeps the version
 * the route captured.
 *
 * The harness is the one of oauth-bootstrap.test.ts: the next-auth shim over
 * @auth/core, GitHub's token and user endpoints stubbed on `fetch`. The tests
 * revoke a cookie by incrementing `sessionVersion` directly.
 *
 * Each test starts from an empty `users` table and leaves it empty: other
 * auth tests count every row.
 */
import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import type { NextAuthConfig } from "next-auth";
import { decode, encode, type JWT } from "next-auth/jwt";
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

import { SESSION_REVALIDATE_MS } from "@/lib/auth/session-constants";
import {
  revalidateSessionToken,
  type SessionUserRow,
} from "@/lib/auth/session-revalidation";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import { dbClient } from "../setup";

const hooks = vi.hoisted(() => ({
  config: null as NextAuthConfig | null,
  // The cookie header of the GitHub callback in flight, for `auth()`.
  requestCookie: null as string | null,
  // Runs when GitHub's user endpoint answers: after the route's check of the
  // session cookie, before NextAuth reaches the adapter.
  onProfileFetch: null as null | (() => Promise<void>),
  // Runs before the `jwt` callback of a sign-in: after the link committed.
  beforeSignInJwt: null as null | (() => Promise<void>),
}));

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The signIn callback writes the last-sign-in cookie through next/headers,
// which has no request scope outside Next.js.
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ set: vi.fn(), get: vi.fn() })),
}));

// The attempt limit needs Redis; it has its own tests (auth-login-attempts.test.ts).
vi.mock("@/lib/auth/login-attempts", () => ({
  countLoginAttempt: vi.fn(async () => undefined),
  clearLoginAttempts: vi.fn(async () => undefined),
}));

// next-auth's Next.js entry cannot load under vitest's Node resolution (see
// oauth-bootstrap.test.ts). Its handlers are rebuilt here over @auth/core the
// way next-auth/index.js does it. The `jwt` callback is wrapped only to give a
// test a point between the link and the token.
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
      const jwt = config.callbacks?.jwt;
      if (jwt && config.callbacks) {
        config.callbacks.jwt = async (params) => {
          if (params.user) await hooks.beforeSignInJwt?.();
          return jwt(params);
        };
      }
      const handler = (request: Request) => Auth(request, config);
      return {
        handlers: { GET: handler, POST: handler },
        // Like next-auth's auth(): the session of the request's original
        // cookies, revoked or not, through the real @auth/core.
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

const ORIGIN = "http://localhost:3135";
// The http name from sessionCookieNames(): AUTH_URL is http here.
const SESSION_COOKIE = "vibeaudit.session-token";
const AUTH_SECRET = "oauth-revoked-session-test-secret-at-least-32-chars";
const EMAIL_DOMAIN = "@oauth-revoked-session.test";
const PASSWORD = "the-password";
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

function email(local: string): string {
  return `${local}${EMAIL_DOMAIN}`;
}

// ---- GitHub stub ------------------------------------------------------------

type GithubUser = { id: number; login: string; name: string; email: string };
const githubUsersByCode = new Map<string, GithubUser>();
const githubUsersByToken = new Map<string, GithubUser>();
let tokenExchanges = 0;

async function githubFetch(input: RequestInfo | URL, init?: RequestInit) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.href === "https://github.com/login/oauth/access_token") {
    tokenExchanges += 1;
    const body = new URLSearchParams(await request.text());
    const user = githubUsersByCode.get(body.get("code") ?? "");
    if (!user) return Response.json({ error: "bad_verification_code" }, { status: 400 });
    const accessToken = `gho_flow_${user.id}_${tokenExchanges}`;
    githubUsersByToken.set(accessToken, user);
    return Response.json({
      access_token: accessToken,
      refresh_token: `ghr_flow_${user.id}_${tokenExchanges}`,
      expires_in: 28_800,
      refresh_token_expires_in: 15_897_600,
      token_type: "bearer",
      scope: "read:user,user:email",
    });
  }
  if (url.href === "https://api.github.com/user") {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
    const user = githubUsersByToken.get(token ?? "");
    if (!user) return Response.json({ message: "Bad credentials" }, { status: 401 });
    await hooks.onProfileFetch?.();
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

function githubUser(id: number, local: string): GithubUser {
  return { id, login: local, name: local, email: email(local) };
}

// ---- Browser ----------------------------------------------------------------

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
  return response;
}

// A browser signing in with email + password through the credentials callback.
async function passwordSignIn(emailAddress: string): Promise<CookieJar> {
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
        password: PASSWORD,
        callbackUrl: `${ORIGIN}/dashboard`,
      }),
    })
  );
  keepCookies(jar, response);
  expect(jar.get(SESSION_COOKIE)).toBeTruthy();
  return jar;
}

// ---- Rows and tokens ---------------------------------------------------------

async function createPasswordUser(local: string) {
  return dbClient.user.create({
    data: {
      email: email(local),
      name: local,
      password: await bcrypt.hash(PASSWORD, 4),
      emailVerified: new Date(),
    },
    select: { id: true, email: true, name: true, role: true, isSuperAdmin: true },
  });
}

function bumpSessionVersion(userId: string) {
  return dbClient.user.update({
    where: { id: userId },
    data: { sessionVersion: { increment: 1 } },
  });
}

async function sessionVersionOf(userId: string): Promise<number> {
  const row = await dbClient.user.findUniqueOrThrow({
    where: { id: userId },
    select: { sessionVersion: true },
  });
  return row.sessionVersion;
}

function readUserRow(id: string): Promise<SessionUserRow | null> {
  return dbClient.user.findUnique({
    where: { id },
    select: { role: true, isSuperAdmin: true, sessionVersion: true },
  });
}

function accountsOf(userId: string) {
  return dbClient.account.findMany({ where: { userId } });
}

// The session cookie the response sets with a value, decoded; null when it
// sets none.
async function issuedSession(response: Response): Promise<JWT | null> {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    const separator = pair.indexOf("=");
    if (pair.slice(0, separator) !== SESSION_COOKIE) continue;
    const value = pair.slice(separator + 1);
    if (value === "") continue;
    const token = await decode({ token: value, secret: AUTH_SECRET, salt: SESSION_COOKIE });
    if (!token) throw new Error("the issued session cookie does not decode");
    return token;
  }
  return null;
}

function redirectTarget(response: Response): string {
  const target = new URL(response.headers.get("location") ?? "", ORIGIN);
  return target.pathname + target.search;
}

// The token a revalidation reads one window after the sign-in check.
function firstDueCheck(token: JWT) {
  if (typeof token.claimsCheckedAt !== "number") {
    throw new Error("the token carries no check time");
  }
  return revalidateSessionToken(
    token,
    token.claimsCheckedAt + SESSION_REVALIDATE_MS + 1,
    readUserRow
  );
}

// ---------------------------------------------------------------------------

describe.sequential("GitHub callback with a revoked session cookie (real Postgres)", () => {
  beforeAll(async () => {
    process.env.AUTH_URL = ORIGIN;
    process.env.AUTH_SECRET = AUTH_SECRET;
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
    if (!hooks.config?.adapter) {
      throw new Error("NextAuth was not configured with an adapter");
    }
  });

  beforeEach(async () => {
    expect(await dbClient.user.count()).toBe(0);
    delete process.env.ALLOW_SIGNUP;
    hooks.onProfileFetch = null;
    hooks.beforeSignInJwt = null;
    tokenExchanges = 0;
    vi.mocked(log.auth).mockClear();
    vi.mocked(log.error).mockClear();
  });

  afterEach(async () => {
    hooks.onProfileFetch = null;
    hooks.beforeSignInJwt = null;
    vi.restoreAllMocks();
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

  it("links nothing to the owner of a revoked cookie and gives at most the GitHub identity its own session (registration open)", async () => {
    process.env.ALLOW_SIGNUP = "true";
    const owner = await createPasswordUser("revoked-owner");
    const browser = await passwordSignIn(owner.email);
    await bumpSessionVersion(owner.id);

    const response = await githubSignIn(githubUser(7001, "own-identity"), browser);

    expect(await accountsOf(owner.id)).toEqual([]);
    const issued = await issuedSession(response);
    expect(issued?.sub).not.toBe(owner.id);
    const identityOwner = await dbClient.user.findUnique({
      where: { email: email("own-identity") },
      include: { accounts: true },
    });
    expect(issued?.sub).toBe(identityOwner?.id);
    expect(identityOwner?.accounts.map((account) => account.providerAccountId)).toEqual([
      "7001",
    ]);
    expect(log.auth).toHaveBeenCalledWith("oauth_revoked_session_stripped", {
      reason: "version_changed",
    });
  });

  it("sends a revoked cookie to signup_closed when registration is closed, links nothing and clears the cookie", async () => {
    const owner = await createPasswordUser("closed-owner");
    const browser = await passwordSignIn(owner.email);
    await bumpSessionVersion(owner.id);

    const response = await githubSignIn(githubUser(7002, "closed-identity"), browser);

    expect(response.status).toBe(302);
    expect(redirectTarget(response)).toBe("/auth/error?reason=signup_closed");
    expect(await accountsOf(owner.id)).toEqual([]);
    expect(await issuedSession(response)).toBeNull();
    expect(response.headers.getSetCookie()).toContain(
      `${SESSION_COOKIE}=; Max-Age=0; Path=/`
    );
    expect(
      await dbClient.user.findUnique({ where: { email: email("closed-identity") } })
    ).toBeNull();
  });

  it("treats a cookie without a session version as revoked", async () => {
    process.env.ALLOW_SIGNUP = "true";
    const owner = await createPasswordUser("legacy-owner");
    const legacy = await encode({
      token: {
        name: owner.name,
        email: owner.email,
        sub: owner.id,
        id: owner.id,
        role: owner.role,
        isSuperAdmin: owner.isSuperAdmin,
      },
      secret: AUTH_SECRET,
      salt: SESSION_COOKIE,
    });

    const response = await githubSignIn(
      githubUser(7003, "legacy-identity"),
      new Map([[SESSION_COOKIE, legacy]])
    );

    expect(await accountsOf(owner.id)).toEqual([]);
    expect((await issuedSession(response))?.sub).not.toBe(owner.id);
    expect(log.auth).toHaveBeenCalledWith("oauth_revoked_session_stripped", {
      reason: "no_version",
    });
  });

  it("refuses the link with session_revoked when the password is reset after the check and before linkAccount", async () => {
    const owner = await createPasswordUser("reset-before-link");
    const browser = await passwordSignIn(owner.email);
    // GitHub answers the profile request after the route checked the cookie.
    hooks.onProfileFetch = async () => {
      hooks.onProfileFetch = null;
      await bumpSessionVersion(owner.id);
    };

    const response = await githubSignIn(githubUser(7004, "late-reset"), browser);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/auth/error?reason=session_revoked");
    expect(await accountsOf(owner.id)).toEqual([]);
    expect(await issuedSession(response)).toBeNull();
    // The error page says this browser's session was closed: the response
    // clears the cookie that was valid at the check.
    expect(response.headers.getSetCookie()).toContain(
      `${SESSION_COOKIE}=; Max-Age=0; Path=/`
    );
    expect(await sessionVersionOf(owner.id)).toBe(1);
    expect(log.auth).toHaveBeenCalledWith("oauth_link_account_refused", {
      reason: "session_revoked",
      provider: "github",
      userId: owner.id,
    });
  });

  it("keeps the captured version in the token when the password is reset after the link committed", async () => {
    const owner = await createPasswordUser("reset-after-link");
    const browser = await passwordSignIn(owner.email);
    hooks.beforeSignInJwt = async () => {
      hooks.beforeSignInJwt = null;
      await bumpSessionVersion(owner.id);
    };

    const response = await githubSignIn(githubUser(7005, "linked-then-reset"), browser);

    expect(redirectTarget(response)).toBe("/dashboard");
    const accounts = await accountsOf(owner.id);
    expect(accounts.map((account) => account.providerAccountId)).toEqual(["7005"]);
    const issued = await issuedSession(response);
    expect(issued).toMatchObject({ sub: owner.id, sessionVersion: 0 });
    expect(await sessionVersionOf(owner.id)).toBe(1);
    expect(await firstDueCheck(issued!)).toBeNull();
  });

  it("issues the version of the snapshot that matched the account when GitHub is unlinked before the token", async () => {
    const first = await githubSignIn(githubUser(7006, "unlinked-later"));
    expect(redirectTarget(first)).toBe("/dashboard");
    const owner = await dbClient.user.findUniqueOrThrow({
      where: { email: email("unlinked-later") },
    });
    // The unlink increments the version right after the adapter read the user
    // by its account.
    const findFirst = prisma.user.findFirst.bind(prisma.user);
    vi.spyOn(prisma.user, "findFirst").mockImplementation(((
      args: Parameters<typeof prisma.user.findFirst>[0]
    ) =>
      findFirst(args).then(async (row) => {
        await bumpSessionVersion(owner.id);
        return row;
      })) as unknown as typeof prisma.user.findFirst);

    const response = await githubSignIn(githubUser(7006, "unlinked-later"));

    expect(prisma.user.findFirst).toHaveBeenCalled();
    const issued = await issuedSession(response);
    expect(issued?.sub).toBe(owner.id);
    expect(issued?.sessionVersion).toBeLessThan(await sessionVersionOf(owner.id));
    expect(await firstDueCheck(issued!)).toBeNull();
  });

  it("stops the callback on a database error during the check, before NextAuth runs", async () => {
    const owner = await createPasswordUser("db-error-owner");
    const browser = await passwordSignIn(owner.email);
    const findUnique = prisma.user.findUnique.bind(prisma.user);
    vi.spyOn(prisma.user, "findUnique").mockImplementation(((
      args: Parameters<typeof prisma.user.findUnique>[0]
    ) =>
      args.select?.sessionVersion && !args.select.role
        ? Promise.reject(new Error("injected failure of the session check"))
        : findUnique(args)) as unknown as typeof prisma.user.findUnique);

    const response = await githubSignIn(githubUser(7007, "db-error-identity"), browser);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/auth/error");
    expect(log.error).toHaveBeenCalledWith(
      "oauth_session_prevalidation_failed",
      expect.objectContaining({ errorName: "Error" })
    );
    // The GitHub code was never exchanged: the handler did not run.
    expect(tokenExchanges).toBe(0);
    expect(await accountsOf(owner.id)).toEqual([]);
    expect(await dbClient.account.count({ where: { providerAccountId: "7007" } })).toBe(0);
  });

  it("answers the sign-in form with the error page URL as JSON on a database error during the check", async () => {
    const owner = await createPasswordUser("db-error-form");
    const browser = await passwordSignIn(owner.email);
    const findUnique = prisma.user.findUnique.bind(prisma.user);
    vi.spyOn(prisma.user, "findUnique").mockImplementation(((
      args: Parameters<typeof prisma.user.findUnique>[0]
    ) =>
      args.select?.sessionVersion && !args.select.role
        ? Promise.reject(new Error("injected failure of the session check"))
        : findUnique(args)) as unknown as typeof prisma.user.findUnique);
    const csrf = await routeGET(
      new NextRequest(`${ORIGIN}/api/auth/csrf`, {
        headers: { cookie: cookieHeader(browser) },
      })
    );
    keepCookies(browser, csrf);
    const { csrfToken } = (await csrf.json()) as { csrfToken: string };

    // The request next-auth/react's signIn("credentials", { redirect: false })
    // sends from the login form. It reads the answer as JSON and takes the
    // error from the `url` it holds.
    const response = await routePOST(
      new NextRequest(`${ORIGIN}/api/auth/callback/credentials`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "X-Auth-Return-Redirect": "1",
          cookie: cookieHeader(browser),
        },
        body: new URLSearchParams({
          csrfToken,
          email: owner.email,
          password: PASSWORD,
          callbackUrl: `${ORIGIN}/dashboard`,
        }),
      })
    );

    expect(response.status).toBe(200);
    const { url } = (await response.json()) as { url: string };
    const target = new URL(url);
    expect(target.origin + target.pathname).toBe(`${ORIGIN}/auth/error`);
    expect(target.searchParams.get("error")).toBe("Configuration");
    expect(log.error).toHaveBeenCalledWith(
      "oauth_session_prevalidation_failed",
      expect.objectContaining({ errorName: "Error" })
    );
  });

  it("links GitHub to the owner of a valid cookie and issues the captured version", async () => {
    const owner = await createPasswordUser("valid-owner");
    const browser = await passwordSignIn(owner.email);

    const response = await githubSignIn(githubUser(7008, "valid-identity"), browser);

    expect(redirectTarget(response)).toBe("/dashboard");
    const accounts = await accountsOf(owner.id);
    expect(accounts.map((account) => account.providerAccountId)).toEqual(["7008"]);
    const issued = await issuedSession(response);
    expect(issued).toMatchObject({ sub: owner.id, sessionVersion: 0 });
    expect(await firstDueCheck(issued!)).not.toBeNull();
    expect(log.auth).not.toHaveBeenCalledWith(
      "oauth_revoked_session_stripped",
      expect.anything()
    );
  });
});

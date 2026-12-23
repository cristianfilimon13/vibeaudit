/**
 * A session cookie bound to its user row, through the real /api/auth session
 * route and the real @auth/core, against real Postgres.
 *
 * The cookies are JWTs encoded here with the test's AUTH_SECRET, as Auth.js
 * encodes them, or issued by a real password sign-in. The tests then change the
 * row and read the session: the `jwt` callback of src/lib/auth.ts decides what
 * the session route answers and what cookie it writes back.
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

import { UserRole } from "@/generated/prisma";
import { SESSION_REVALIDATE_MS } from "@/lib/auth/session-constants";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import { dbClient } from "../setup";

const hooks = vi.hoisted(() => ({
  config: null as NextAuthConfig | null,
  // Runs inside bcrypt.compare, before the comparison: a test changes the row
  // while authorize checks the password it read.
  duringCompare: null as null | (() => Promise<void>),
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

// Hash at cost 4 instead of 12, as in password-account-lifecycle.test.ts:
// compare() reads the cost from the stored hash, so authorize still checks the
// real stored value.
vi.mock("bcryptjs", async (importOriginal) => {
  const actual = (await importOriginal<typeof import("bcryptjs")>()).default;
  return {
    default: {
      ...actual,
      hash: (password: string) => actual.hash(password, 4),
      compare: async (password: string, hash: string) => {
        await hooks.duringCompare?.();
        return actual.compare(password, hash);
      },
    },
  };
});

// next-auth's Next.js entry cannot load under vitest's Node resolution (see
// oauth-bootstrap.test.ts). Its handlers are rebuilt here over @auth/core the
// way next-auth/index.js does it, so the session route, the CSRF check, the
// credentials callback and the JWT are the real ones.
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
        auth: vi.fn(),
        signIn: vi.fn(),
        signOut: vi.fn(),
      };
    },
  };
});

const ORIGIN = "http://localhost:3135";
// The http name from sessionCookieNames(): AUTH_URL is http here.
const SESSION_COOKIE = "vibeaudit.session-token";
const AUTH_SECRET = "session-revalidation-test-secret-at-least-32-chars";
const EMAIL_DOMAIN = "@session-revalidation.test";
const PASSWORD = "the-password";
const ENV_KEYS = [
  "AUTH_URL",
  "AUTH_SECRET",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

type RouteHandler = (request: NextRequest) => Promise<Response>;
let routeGET: RouteHandler;
let routePOST: RouteHandler;

type Row = {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  isSuperAdmin: boolean;
  sessionVersion: number;
};

async function createUser(
  local: string,
  rights: { role: UserRole; isSuperAdmin: boolean }
): Promise<Row> {
  return dbClient.user.create({
    data: {
      email: `${local}${EMAIL_DOMAIN}`,
      name: local,
      password: await bcrypt.hash(PASSWORD, 4),
      emailVerified: new Date(),
      ...rights,
    },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      isSuperAdmin: true,
      sessionVersion: true,
    },
  });
}

function bumpSessionVersion(userId: string) {
  return dbClient.user.update({
    where: { id: userId },
    data: { sessionVersion: { increment: 1 } },
  });
}

// The token a sign-in of `row` wrote, its claims checked at `checkedAt`.
function tokenFor(row: Row, checkedAt: number | undefined): JWT {
  return {
    name: row.name,
    email: row.email,
    sub: row.id,
    id: row.id,
    role: row.role,
    isSuperAdmin: row.isSuperAdmin,
    sessionVersion: row.sessionVersion,
    claimsCheckedAt: checkedAt,
  };
}

function encodeCookie(token: JWT): Promise<string> {
  return encode({ token, secret: AUTH_SECRET, salt: SESSION_COOKIE });
}

async function decodeCookie(value: string): Promise<JWT> {
  const token = await decode({ token: value, secret: AUTH_SECRET, salt: SESSION_COOKIE });
  if (!token) throw new Error("the session cookie does not decode");
  return token;
}

function setCookies(response: Response): Map<string, { value: string; raw: string }> {
  const cookies = new Map<string, { value: string; raw: string }>();
  for (const raw of response.headers.getSetCookie()) {
    const pair = raw.split(";")[0] ?? "";
    const separator = pair.indexOf("=");
    cookies.set(pair.slice(0, separator), { value: pair.slice(separator + 1), raw });
  }
  return cookies;
}

// The session cookie the response writes back; null when it writes none.
function writtenSessionCookie(response: Response) {
  return setCookies(response).get(SESSION_COOKIE) ?? null;
}

type SessionBody = {
  user?: { id?: string; email?: string; role?: string; isSuperAdmin?: boolean };
} | null;

async function readSession(cookieValue: string) {
  const response = await routeGET(
    new NextRequest(`${ORIGIN}/api/auth/session`, {
      headers: { cookie: `${SESSION_COOKIE}=${cookieValue}` },
    })
  );
  return { response, body: (await response.json()) as SessionBody };
}

function expectCookieCleared(response: Response) {
  const written = writtenSessionCookie(response);
  expect(written?.value).toBe("");
  expect(written?.raw).toMatch(/max-age=0/i);
}

// A browser signing in with email + password through the credentials callback.
async function passwordSignIn(emailAddress: string) {
  const csrf = await routeGET(new NextRequest(`${ORIGIN}/api/auth/csrf`));
  const csrfCookie = [...setCookies(csrf)].map(([name, { value }]) => `${name}=${value}`);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };

  return routePOST(
    new NextRequest(`${ORIGIN}/api/auth/callback/credentials`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: csrfCookie.join("; "),
      },
      body: new URLSearchParams({
        csrfToken,
        email: emailAddress,
        password: PASSWORD,
        callbackUrl: `${ORIGIN}/dashboard`,
      }),
    })
  );
}

// Runs `read` on a clock one revalidation window later, so the check of a
// token issued now is due.
async function oneWindowLater<T>(read: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + SESSION_REVALIDATE_MS + 1_000 });
  try {
    return await read();
  } finally {
    vi.useRealTimers();
  }
}

// `prisma.user.findUnique` with the sign-in read (by id, inside `jwt`)
// rejected; authorize's read by email goes through.
function failSignInRead() {
  const findUnique = prisma.user.findUnique.bind(prisma.user);
  return vi.spyOn(prisma.user, "findUnique").mockImplementation(((
    args: Parameters<typeof prisma.user.findUnique>[0]
  ) =>
    "id" in args.where && args.where.id !== undefined
      ? Promise.reject(new Error("injected failure of the sign-in read"))
      : findUnique(args)) as unknown as typeof prisma.user.findUnique);
}

const STALE = () => Date.now() - SESSION_REVALIDATE_MS - 60_000;
const ONE_MINUTE_AGO = () => Date.now() - 60_000;

describe.sequential("session bound to the user row (real Postgres)", () => {
  beforeAll(async () => {
    process.env.AUTH_URL = ORIGIN;
    process.env.AUTH_SECRET = AUTH_SECRET;
    // Credentials only: no GitHub provider, and no GITHUB_APP_* group for
    // validateEnv() to complete.
    delete process.env.GITHUB_APP_CLIENT_ID;
    delete process.env.GITHUB_APP_CLIENT_SECRET;

    const route = await import("@/app/api/auth/[...nextauth]/route");
    routeGET = route.GET;
    routePOST = route.POST;
    if (!hooks.config?.callbacks?.jwt) {
      throw new Error("NextAuth was not configured with a jwt callback");
    }
  });

  beforeEach(async () => {
    expect(await dbClient.user.count()).toBe(0);
    hooks.duringCompare = null;
    vi.mocked(log.warn).mockClear();
    vi.mocked(log.error).mockClear();
    vi.mocked(log.auth).mockClear();
  });

  afterEach(async () => {
    hooks.duringCompare = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  afterAll(async () => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    await prisma.$disconnect();
  });

  it("drops the rights of a demoted admin at the first due check, with no update trigger", async () => {
    const admin = await createUser("demoted", { role: UserRole.ADMIN, isSuperAdmin: true });
    const cookie = await encodeCookie(tokenFor(admin, STALE()));
    await dbClient.user.update({
      where: { id: admin.id },
      data: { role: UserRole.USER, isSuperAdmin: false },
    });
    const before = Date.now();

    const { response, body } = await readSession(cookie);

    expect(body?.user).toMatchObject({ id: admin.id, role: "USER", isSuperAdmin: false });
    const written = writtenSessionCookie(response);
    expect(written?.value).toBeTruthy();
    const reissued = await decodeCookie(written!.value);
    expect(reissued).toMatchObject({ role: "USER", isSuperAdmin: false, sessionVersion: 0 });
    expect(reissued.claimsCheckedAt).toBeGreaterThanOrEqual(before);
  });

  it("keeps the claims and reads no row while the last check is under the window", async () => {
    const admin = await createUser("recent", { role: UserRole.ADMIN, isSuperAdmin: true });
    const checkedAt = ONE_MINUTE_AGO();
    const cookie = await encodeCookie(tokenFor(admin, checkedAt));
    await dbClient.user.update({
      where: { id: admin.id },
      data: { role: UserRole.USER, isSuperAdmin: false },
    });
    const reads = vi.spyOn(prisma.user, "findUnique");

    const { response, body } = await readSession(cookie);

    expect(body?.user).toMatchObject({ role: "ADMIN", isSuperAdmin: true });
    expect(reads).not.toHaveBeenCalled();
    const reissued = await decodeCookie(writtenSessionCookie(response)!.value);
    expect(reissued).toMatchObject({ role: "ADMIN", isSuperAdmin: true, claimsCheckedAt: checkedAt });
  });

  it("closes the session and clears the cookie when the row's version went up", async () => {
    const user = await createUser("revoked", { role: UserRole.USER, isSuperAdmin: false });
    const cookie = await encodeCookie(tokenFor(user, STALE()));
    await bumpSessionVersion(user.id);

    const { response, body } = await readSession(cookie);

    expect(body).toBeNull();
    expectCookieCleared(response);
  });

  it("changes nothing on POST /api/auth/session with rights in the payload", async () => {
    const user = await createUser("escalate", { role: UserRole.USER, isSuperAdmin: false });
    const checkedAt = ONE_MINUTE_AGO();
    const sessionCookie = await encodeCookie(tokenFor(user, checkedAt));

    const csrf = await routeGET(new NextRequest(`${ORIGIN}/api/auth/csrf`));
    const cookies = [...setCookies(csrf)].map(([name, { value }]) => `${name}=${value}`);
    const { csrfToken } = (await csrf.json()) as { csrfToken: string };
    const reads = vi.spyOn(prisma.user, "findUnique");

    const response = await routePOST(
      new NextRequest(`${ORIGIN}/api/auth/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: [...cookies, `${SESSION_COOKIE}=${sessionCookie}`].join("; "),
        },
        body: JSON.stringify({
          csrfToken,
          data: { role: "ADMIN", isSuperAdmin: true, sessionVersion: 99 },
        }),
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      user: { role: "USER", isSuperAdmin: false },
    });
    const reissued = await decodeCookie(writtenSessionCookie(response)!.value);
    expect(reissued).toMatchObject({
      role: "USER",
      isSuperAdmin: false,
      sessionVersion: 0,
      claimsCheckedAt: checkedAt,
    });
    // `update` is an ordinary read: inside the window it reads no row.
    expect(reads).not.toHaveBeenCalled();
  });

  it("closes a token issued without a session version", async () => {
    const admin = await createUser("legacy", { role: UserRole.ADMIN, isSuperAdmin: true });
    const legacy = tokenFor(admin, undefined);
    delete legacy.sessionVersion;
    delete legacy.claimsCheckedAt;

    const { response, body } = await readSession(await encodeCookie(legacy));

    expect(body).toBeNull();
    expectCookieCleared(response);
  });

  it("closes the session at the first due check after the row is deleted", async () => {
    const user = await createUser("deleted", { role: UserRole.USER, isSuperAdmin: false });
    const cookie = await encodeCookie(tokenFor(user, STALE()));
    await dbClient.user.delete({ where: { id: user.id } });

    const { response, body } = await readSession(cookie);

    expect(body).toBeNull();
    expectCookieCleared(response);
  });

  // The refusal reads the version stored on the row, so the same cookie is
  // refused again on every later read.
  it("keeps a revoked token refused on a replay, with the new version stored on the row", async () => {
    const user = await createUser("rollback", { role: UserRole.USER, isSuperAdmin: false });
    const cookie = await encodeCookie(tokenFor(user, STALE()));
    await bumpSessionVersion(user.id);

    expect((await readSession(cookie)).body).toBeNull();

    const row = await dbClient.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { sessionVersion: true },
    });
    expect(row.sessionVersion).toBe(1);

    const replay = await readSession(cookie);
    expect(replay.body).toBeNull();
    expectCookieCleared(replay.response);
  });

  it("issues the version of the row whose hash it checked, and closes it at the first due check", async () => {
    const user = await createUser("race", { role: UserRole.USER, isSuperAdmin: false });
    hooks.duringCompare = async () => {
      hooks.duringCompare = null;
      await bumpSessionVersion(user.id);
    };

    const signIn = await passwordSignIn(user.email);

    const written = writtenSessionCookie(signIn);
    expect(written?.value).toBeTruthy();
    const issued = await decodeCookie(written!.value);
    expect(issued).toMatchObject({ id: user.id, sessionVersion: 0 });
    expect(
      (await dbClient.user.findUniqueOrThrow({ where: { id: user.id } })).sessionVersion
    ).toBe(1);

    const later = await oneWindowLater(() => readSession(written!.value));
    expect(later.body).toBeNull();
    expectCookieCleared(later.response);
  });

  it("issues no session cookie when the sign-in read of the row fails", async () => {
    const user = await createUser("sign-in-read", { role: UserRole.USER, isSuperAdmin: false });
    failSignInRead();

    const signIn = await passwordSignIn(user.email);

    expect(writtenSessionCookie(signIn)).toBeNull();
    expect(signIn.headers.get("location")).toContain("/auth/error");
    expect(log.error).toHaveBeenCalledWith(
      "sign_in_user_read_failed",
      expect.objectContaining({ userId: user.id, errorName: "Error" })
    );
  });

  it("refuses a sign-in whose user carries no session version, and says so in the app log", async () => {
    const user = await createUser("no-version", { role: UserRole.USER, isSuperAdmin: false });
    const jwt = hooks.config!.callbacks!.jwt!;

    // A user object without the version, and no linking session: there is no
    // version to issue, so the sign-in fails before a token exists.
    await expect(
      jwt({
        token: { sub: user.id, id: user.id, role: user.role, email: user.email },
        user: { id: user.id, email: user.email, role: user.role },
        account: null,
        trigger: "signIn",
      })
    ).rejects.toThrow("The signed-in user carries no session version");
    expect(log.auth).toHaveBeenCalledWith("sign_in_refused", {
      userId: user.id,
      reason: "no_session_version",
    });
  });

  it("keeps the session without rights on a failed re-read, and restores them on the next read", async () => {
    const admin = await createUser("db-error", { role: UserRole.ADMIN, isSuperAdmin: true });
    const checkedAt = STALE();
    const cookie = await encodeCookie(tokenFor(admin, checkedAt));
    vi.spyOn(prisma.user, "findUnique").mockRejectedValueOnce(new Error("connection lost"));

    const failed = await readSession(cookie);

    expect(failed.body?.user).toMatchObject({ id: admin.id, role: "USER", isSuperAdmin: false });
    expect(log.warn).toHaveBeenCalledWith("session_revalidation_failed", {
      userId: admin.id,
      errorName: "Error",
    });
    const kept = writtenSessionCookie(failed.response);
    expect(kept?.value).toBeTruthy();
    expect(await decodeCookie(kept!.value)).toMatchObject({ claimsCheckedAt: checkedAt });

    const next = await readSession(kept!.value);

    expect(next.body?.user).toMatchObject({ role: "ADMIN", isSuperAdmin: true });
  });
});

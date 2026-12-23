/**
 * The life of a password account across its parts,
 * on a real Postgres. The register route writes the row through the
 * bootstrap service, the set-password CLI rewrites it, and credentials
 * `authorize` (src/lib/auth.ts) must accept what both wrote. Each part has
 * unit tests against a mock of the others; here they run together.
 *
 * A credential change (the CLI reset, a disconnect from Settings) must also
 * close the sessions issued before it: the row's `sessionVersion` goes up in
 * the same write, and a token signed in earlier is refused at its next check.
 *
 * Each test starts from an empty `users` table and leaves it empty: the
 * first-account rule counts every row.
 */
import { Readable, Writable } from "node:stream";

import type { NextAuthConfig, User } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as registerPOST } from "@/app/api/auth/register/route";
import type { UserRole } from "@/generated/prisma";
import { disconnectAccount, LastProviderError } from "@/lib/auth/connected-accounts";
import { SESSION_REVALIDATE_MS } from "@/lib/auth/session-constants";
import { revalidateSessionToken } from "@/lib/auth/session-revalidation";
import { prisma } from "@/lib/prisma";

import { main as setPassword, type SetPasswordIo } from "../../../scripts/set-password";
import { dbClient } from "../setup";

const captured = vi.hoisted(() => ({ config: null as NextAuthConfig | null }));

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The route and the CLI hash at cost 12: about 1 s per hash on an idle machine,
// several per test. Hash at cost 4 instead; compare() reads the cost from the
// stored hash, so authorize still checks the real stored value.
vi.mock("bcryptjs", async (importOriginal) => {
  const actual = (await importOriginal<typeof import("bcryptjs")>()).default;
  return {
    default: { ...actual, hash: (password: string) => actual.hash(password, 4) },
  };
});

// next-auth's Next.js entry cannot load under vitest's Node resolution (see
// oauth-bootstrap.test.ts). These tests need only the config it receives, for
// the credentials provider's authorize.
vi.mock("next-auth", () => ({
  default: (config: NextAuthConfig) => {
    captured.config = config;
    return {
      handlers: { GET: vi.fn(), POST: vi.fn() },
      auth: vi.fn(),
      signIn: vi.fn(),
      signOut: vi.fn(),
    };
  },
}));

// The attempt limit needs Redis; it has its own tests (auth-login-attempts.test.ts).
vi.mock("@/lib/auth/login-attempts", () => ({
  countLoginAttempt: vi.fn(async () => undefined),
  clearLoginAttempts: vi.fn(async () => undefined),
}));

// A linked GitHub account counts as a usable sign-in method only with the
// GitHub App configured. The developer's instance config stays out of the
// test: the App is on here.
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  isGithubAppEnabled: () => true,
}));

const EMAIL_DOMAIN = "@password-lifecycle.test";
const ADMIN_EMAIL = `admin${EMAIL_DOMAIN}`;
const ADMIN_PASSWORD = "first-password";
const originalAllowSignup = process.env.ALLOW_SIGNUP;

type Authorize = (credentials: Record<string, unknown>) => Promise<{
  id: string;
  role: UserRole;
  isSuperAdmin: boolean;
  sessionVersion: number;
} | null>;

type JwtCallback = NonNullable<NonNullable<NextAuthConfig["callbacks"]>["jwt"]>;

let authorize: Authorize;
let jwtCallback: JwtCallback;

function register(body: { name: string; email: string; password: string }) {
  return registerPOST(
    new NextRequest("http://localhost:3135/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

async function registerAdmin() {
  const response = await register({
    name: "First Admin",
    email: ADMIN_EMAIL,
    password: ADMIN_PASSWORD,
  });
  expect(response.status).toBe(201);
}

// The CLI with the password piped on stdin, as `printf 'secret\n' | …`.
async function runSetPassword(emailAddress: string, password: string) {
  const sink = () =>
    new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
  const io: SetPasswordIo = {
    stdin: Readable.from([`${password}\n`]),
    stdout: sink(),
    stderr: sink(),
  };
  return setPassword(["--email", emailAddress], io);
}

async function storedPassword(emailAddress: string) {
  const user = await dbClient.user.findUniqueOrThrow({
    where: { email: emailAddress },
    select: { password: true },
  });
  return user.password;
}

async function storedSessionVersion(emailAddress: string) {
  const user = await dbClient.user.findUniqueOrThrow({
    where: { email: emailAddress },
    select: { sessionVersion: true },
  });
  return user.sessionVersion;
}

async function adminId() {
  const user = await dbClient.user.findUniqueOrThrow({
    where: { email: ADMIN_EMAIL },
    select: { id: true },
  });
  return user.id;
}

function linkGithub(userId: string) {
  return dbClient.account.create({
    data: {
      userId,
      type: "oauth",
      provider: "github",
      providerAccountId: `gh-${userId}`,
    },
  });
}

// The token a password sign-in issues: authorize, then the sign-in branch of
// the real `jwt` callback.
async function signInToken(emailAddress: string, password: string): Promise<JWT> {
  const user = await authorize({ email: emailAddress, password });
  if (!user) throw new Error(`password sign-in failed for ${emailAddress}`);
  const token = await jwtCallback({
    token: { sub: user.id, id: user.id, role: user.role, email: emailAddress },
    user: user as User,
    account: null,
    trigger: "signIn",
  });
  if (!token) throw new Error("the jwt callback issued no token");
  return token;
}

// The first due check of `token`, with the row read through Prisma.
function revalidateWhenDue(token: JWT) {
  if (typeof token.claimsCheckedAt !== "number") {
    throw new Error("the token carries no check time");
  }
  return revalidateSessionToken(
    token,
    token.claimsCheckedAt + SESSION_REVALIDATE_MS + 1,
    (id) =>
      prisma.user.findUnique({
        where: { id },
        select: { role: true, isSuperAdmin: true, sessionVersion: true },
      })
  );
}

describe.sequential("password accounts across register, CLI reset and sign-in (real Postgres)", () => {
  beforeAll(async () => {
    await import("@/lib/auth");
    const provider = captured.config?.providers.find(
      (candidate) => typeof candidate !== "function" && candidate.id === "credentials"
    ) as { options?: { authorize?: Authorize } } | undefined;
    // @auth/core's Credentials() keeps the user's config under `options`.
    if (!provider?.options?.authorize) {
      throw new Error("NextAuth was not configured with a credentials authorize");
    }
    authorize = provider.options.authorize;
    if (!captured.config?.callbacks?.jwt) {
      throw new Error("NextAuth was not configured with a jwt callback");
    }
    jwtCallback = captured.config.callbacks.jwt;
  });

  beforeEach(async () => {
    expect(await dbClient.user.count()).toBe(0);
    delete process.env.ALLOW_SIGNUP;
  });

  afterEach(async () => {
    if (originalAllowSignup === undefined) {
      delete process.env.ALLOW_SIGNUP;
    } else {
      process.env.ALLOW_SIGNUP = originalAllowSignup;
    }
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("makes the first registration the admin, and that account signs in with its password", async () => {
    await registerAdmin();

    const row = await dbClient.user.findUniqueOrThrow({ where: { email: ADMIN_EMAIL } });
    expect(row.role).toBe("ADMIN");
    expect(row.isSuperAdmin).toBe(true);
    expect(row.emailVerified).toBeInstanceOf(Date);

    const signedIn = await authorize({
      email: " Admin@Password-Lifecycle.TEST ",
      password: ADMIN_PASSWORD,
    });
    expect(signedIn).toMatchObject({ id: row.id, role: "ADMIN", isSuperAdmin: true });
    expect(await authorize({ email: ADMIN_EMAIL, password: "wrong-password" })).toBeNull();
  });

  // The closed check must run before the email check, or a
  // closed instance answers 400 for the admin's email and 403 for any other.
  it("answers the same 403 for a new email and for the admin's email once registration is closed", async () => {
    await registerAdmin();

    const newEmail = await register({
      name: "Stranger",
      email: `stranger${EMAIL_DOMAIN}`,
      password: "stranger-password",
    });
    const adminEmail = await register({
      name: "Stranger",
      email: "ADMIN@password-lifecycle.test",
      password: "stranger-password",
    });

    expect(newEmail.status).toBe(403);
    expect(adminEmail.status).toBe(403);
    expect(await adminEmail.json()).toEqual(await newEmail.json());
    expect(await dbClient.user.count()).toBe(1);
  });

  it("lets a second account in as a USER that signs in, when ALLOW_SIGNUP=true", async () => {
    await registerAdmin();
    process.env.ALLOW_SIGNUP = "true";

    const response = await register({
      name: "Second",
      email: `second${EMAIL_DOMAIN}`,
      password: "second-password",
    });

    expect(response.status).toBe(201);
    expect(
      await authorize({ email: `second${EMAIL_DOMAIN}`, password: "second-password" })
    ).toMatchObject({ role: "USER", isSuperAdmin: false });
  });

  it("replaces the password from the CLI: the new one signs in, the old one no longer does", async () => {
    await registerAdmin();

    expect(await runSetPassword(ADMIN_EMAIL, "after-reset-1")).toBe(0);

    expect(await authorize({ email: ADMIN_EMAIL, password: "after-reset-1" })).toMatchObject({
      role: "ADMIN",
    });
    expect(await authorize({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })).toBeNull();
  });

  // Regression: the CLI wrote the hash but not emailVerified, and
  // authorize refuses a row without it, so the reset reported success and the
  // sign-in still failed.
  it("unlocks from the CLI an older account that has no emailVerified", async () => {
    const legacyEmail = `legacy${EMAIL_DOMAIN}`;
    const { default: bcrypt } = await import("bcryptjs");
    await dbClient.user.create({
      data: {
        email: legacyEmail,
        name: "Legacy",
        password: await bcrypt.hash("legacy-password", 4),
        emailVerified: null,
      },
    });
    expect(await authorize({ email: legacyEmail, password: "legacy-password" })).toBeNull();

    expect(await runSetPassword(legacyEmail, "after-reset-1")).toBe(0);

    expect(await authorize({ email: legacyEmail, password: "after-reset-1" })).not.toBeNull();
  });

  // bcrypt reads only the first 72 bytes, so a reset
  // that changes only the bytes after 72 would leave the old password working.
  it("refuses a CLI password over 72 bytes and leaves the stored password as it was", async () => {
    await registerAdmin();
    const before = await storedPassword(ADMIN_EMAIL);

    expect(await runSetPassword(ADMIN_EMAIL, `${"x".repeat(72)}new`)).toBe(1);

    expect(await storedPassword(ADMIN_EMAIL)).toBe(before);
    expect(await authorize({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })).not.toBeNull();
  });

  describe("a credential change closes the sessions issued before it", () => {
    it("the CLI reset raises the session version by exactly 1, and an earlier token is refused", async () => {
      await registerAdmin();
      const token = await signInToken(ADMIN_EMAIL, ADMIN_PASSWORD);
      const before = await storedSessionVersion(ADMIN_EMAIL);
      expect(token.sessionVersion).toBe(before);
      expect(await revalidateWhenDue(token)).not.toBeNull();

      expect(await runSetPassword(ADMIN_EMAIL, "after-reset-1")).toBe(0);

      expect(await storedSessionVersion(ADMIN_EMAIL)).toBe(before + 1);
      expect(await revalidateWhenDue(token)).toBeNull();
    });

    it("removing the password raises the version by exactly 1, and an earlier token is refused", async () => {
      await registerAdmin();
      const userId = await adminId();
      await linkGithub(userId);
      const token = await signInToken(ADMIN_EMAIL, ADMIN_PASSWORD);
      const before = await storedSessionVersion(ADMIN_EMAIL);

      await expect(disconnectAccount(userId, "credentials")).resolves.toEqual({
        disconnected: true,
      });

      expect(await storedPassword(ADMIN_EMAIL)).toBeNull();
      expect(await storedSessionVersion(ADMIN_EMAIL)).toBe(before + 1);
      expect(await revalidateWhenDue(token)).toBeNull();
    });

    it("unlinking GitHub raises the version by exactly 1, and an earlier token is refused", async () => {
      await registerAdmin();
      const userId = await adminId();
      await linkGithub(userId);
      const token = await signInToken(ADMIN_EMAIL, ADMIN_PASSWORD);
      const before = await storedSessionVersion(ADMIN_EMAIL);

      await expect(disconnectAccount(userId, "github")).resolves.toEqual({
        disconnected: true,
      });

      expect(await dbClient.account.count({ where: { userId } })).toBe(0);
      expect(await storedSessionVersion(ADMIN_EMAIL)).toBe(before + 1);
      expect(await revalidateWhenDue(token)).toBeNull();
    });

    it("a refused disconnect of the last sign-in method leaves the version as it was", async () => {
      await registerAdmin();
      const userId = await adminId();
      const token = await signInToken(ADMIN_EMAIL, ADMIN_PASSWORD);
      const before = await storedSessionVersion(ADMIN_EMAIL);

      await expect(disconnectAccount(userId, "credentials")).rejects.toBeInstanceOf(
        LastProviderError
      );

      expect(await storedPassword(ADMIN_EMAIL)).not.toBeNull();
      expect(await storedSessionVersion(ADMIN_EMAIL)).toBe(before);
      expect(await revalidateWhenDue(token)).not.toBeNull();
    });
  });
});

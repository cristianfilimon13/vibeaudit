/**
 * The first-account rule under a real advisory lock.
 *
 * No tx-fixture here: the service opens its own `prisma.$transaction`, and the
 * point of these tests is that two of those transactions, run at the same time
 * against the real database, are serialized by `pg_advisory_xact_lock`. Each
 * test starts from an empty `users` table and leaves it empty.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createUserWithBootstrap,
  type BootstrapUserResult,
} from "@/lib/auth/bootstrap-user";
import { decryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";
import { prisma } from "@/lib/prisma";

import { dbClient } from "../setup";

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const EMAIL_DOMAIN = "@bootstrap-user.test";
const originalAllowSignup = process.env.ALLOW_SIGNUP;

function email(local: string): string {
  return `${local}${EMAIL_DOMAIN}`;
}

function okResults(results: BootstrapUserResult[]) {
  return results.filter(
    (result): result is Extract<BootstrapUserResult, { ok: true }> => result.ok
  );
}

describe.sequential("createUserWithBootstrap (real Postgres)", () => {
  beforeEach(async () => {
    // The first-account rule depends on the table being empty.
    expect(await dbClient.user.count()).toBe(0);
  });

  afterEach(async () => {
    if (originalAllowSignup === undefined) {
      delete process.env.ALLOW_SIGNUP;
    } else {
      process.env.ALLOW_SIGNUP = originalAllowSignup;
    }
    // Accounts cascade with their user.
    await dbClient.user.deleteMany({
      where: { email: { endsWith: EMAIL_DOMAIN } },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("lets exactly one of two parallel sign-ups through when ALLOW_SIGNUP=false", async () => {
    process.env.ALLOW_SIGNUP = "false";

    const results = await Promise.all([
      createUserWithBootstrap({ email: email("a"), name: "A", passwordHash: "hash-a" }),
      createUserWithBootstrap({ email: email("b"), name: "B", passwordHash: "hash-b" }),
    ]);

    const created = okResults(results);
    expect(created).toHaveLength(1);
    expect(created[0]?.firstUser).toBe(true);
    expect(created[0]?.user.role).toBe("ADMIN");
    expect(created[0]?.user.isSuperAdmin).toBe(true);
    expect(created[0]?.user.emailVerified).toBeInstanceOf(Date);
    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, reason: "SIGNUP_CLOSED" },
    ]);
    expect(await dbClient.user.count()).toBe(1);
  });

  it("makes one ADMIN and one USER from two parallel sign-ups when ALLOW_SIGNUP=true", async () => {
    process.env.ALLOW_SIGNUP = "true";

    const results = await Promise.all([
      createUserWithBootstrap({ email: email("a"), name: "A", passwordHash: "hash-a" }),
      createUserWithBootstrap({ email: email("b"), name: "B", passwordHash: "hash-b" }),
    ]);

    const created = okResults(results);
    expect(created).toHaveLength(2);
    expect(created.filter((result) => result.firstUser)).toHaveLength(1);

    const rows = await dbClient.user.findMany({
      where: { email: { endsWith: EMAIL_DOMAIN } },
      select: { role: true, isSuperAdmin: true, emailVerified: true },
    });
    expect(rows.map((row) => `${row.role}:${row.isSuperAdmin}`).sort()).toEqual([
      "ADMIN:true",
      "USER:false",
    ]);
    expect(rows.every((row) => row.emailVerified instanceof Date)).toBe(true);
  });

  it("refuses an email that already exists, without creating a row", async () => {
    process.env.ALLOW_SIGNUP = "true";
    await createUserWithBootstrap({ email: email("taken"), name: "First" });

    const result = await createUserWithBootstrap({
      email: email("taken"),
      name: "Second",
    });

    expect(result).toEqual({ ok: false, reason: "EMAIL_TAKEN" });
    expect(await dbClient.user.count()).toBe(1);
  });

  it("answers SIGNUP_CLOSED, not EMAIL_TAKEN, for an existing email when registration is closed", async () => {
    process.env.ALLOW_SIGNUP = "false";
    await createUserWithBootstrap({ email: email("admin"), name: "Admin" });

    const result = await createUserWithBootstrap({
      email: email("admin"),
      name: "Someone",
    });

    expect(result).toEqual({ ok: false, reason: "SIGNUP_CLOSED" });
    expect(await dbClient.user.count()).toBe(1);
  });

  it("stores the account with encrypted access and refresh tokens and no id token", async () => {
    process.env.ALLOW_SIGNUP = "false";

    const result = await createUserWithBootstrap({
      email: email("oauth"),
      name: "OAuth",
      image: "https://avatars.githubusercontent.com/u/1",
      account: {
        type: "oauth",
        provider: "github",
        providerAccountId: "gh-bootstrap-1",
        access_token: "gho_plain_access_token",
        refresh_token: "ghr_plain_refresh_token",
        token_type: "bearer",
        scope: "read:user,user:email",
        expires_at: 1_900_000_000,
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.password).toBeNull();
    expect(result.user.image).toBe("https://avatars.githubusercontent.com/u/1");

    const account = await dbClient.account.findUniqueOrThrow({
      where: {
        provider_providerAccountId: {
          provider: "github",
          providerAccountId: "gh-bootstrap-1",
        },
      },
    });
    expect(account.userId).toBe(result.user.id);
    expect(account.access_token).not.toBe("gho_plain_access_token");
    expect(decryptOAuthToken(account.access_token!)).toBe("gho_plain_access_token");
    expect(account.refresh_token).toMatch(/^v2:/);
    expect(decryptOAuthToken(account.refresh_token!)).toBe("ghr_plain_refresh_token");
    expect(account.expires_at).toBe(1_900_000_000);
    expect(account.id_token).toBeNull();
    expect(account.token_type).toBe("bearer");
    expect(account.scope).toBe("read:user,user:email");
  });

  it("stores no refresh token when the sign-in brings none", async () => {
    process.env.ALLOW_SIGNUP = "false";

    const result = await createUserWithBootstrap({
      email: email("no-refresh"),
      name: "No refresh",
      account: {
        type: "oauth",
        provider: "github",
        providerAccountId: "gh-bootstrap-no-refresh",
        access_token: "gho_without_expiry",
        refresh_token: null,
        expires_at: null,
      },
    });

    expect(result.ok).toBe(true);
    const account = await dbClient.account.findUniqueOrThrow({
      where: {
        provider_providerAccountId: {
          provider: "github",
          providerAccountId: "gh-bootstrap-no-refresh",
        },
      },
    });
    expect(account.refresh_token).toBeNull();
    expect(account.expires_at).toBeNull();
  });

  it("rolls the user back when the Account insert fails", async () => {
    process.env.ALLOW_SIGNUP = "true";
    const owner = await createUserWithBootstrap({
      email: email("owner"),
      name: "Owner",
      account: {
        type: "oauth",
        provider: "github",
        providerAccountId: "gh-duplicate",
        access_token: "gho_owner",
      },
    });
    expect(owner.ok).toBe(true);
    const countBefore = await dbClient.user.count();

    await expect(
      createUserWithBootstrap({
        email: email("intruder"),
        name: "Intruder",
        account: {
          type: "oauth",
          provider: "github",
          providerAccountId: "gh-duplicate",
          access_token: "gho_intruder",
        },
      })
    ).rejects.toMatchObject({ code: "P2002" });

    expect(await dbClient.user.count()).toBe(countBefore);
    expect(
      await dbClient.user.findUnique({ where: { email: email("intruder") } })
    ).toBeNull();
  });
});

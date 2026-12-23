/**
 * The GitHub user-token store on a real database: the per-Account advisory lock
 * and the token write of a GitHub sign-in.
 *
 * No tx-fixture: the store opens its own transactions, and the lock tests need
 * two of them at once. A second lock holder comes from a plain `pg` connection,
 * outside the app's pool. Each test creates its own users and deletes them;
 * their accounts cascade.
 */
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  decryptOAuthToken,
  encryptOAuthToken,
} from "@/lib/crypto/oauth-token-encryption";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import {
  GITHUB_TOKEN_LOCK_NAMESPACE,
  persistGithubSignInTokens,
  withGithubAccountTokenLock,
} from "@/lib/github/user-token-store";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import { dbClient } from "../setup";

// Two connections in the app pool: two held transactions exhaust it, so a third
// cannot start. Set before the lazy client in src/lib/prisma.ts exists.
vi.hoisted(() => {
  process.env.DATABASE_POOL_MAX = "2";
});

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const EMAIL_DOMAIN = "@user-token-store.test";

type StoredTokens = {
  access_token?: string | null;
  refresh_token?: string | null;
  expires_at?: number | null;
};

async function seedAccount(local: string, data: StoredTokens = {}) {
  const user = await dbClient.user.create({
    data: { email: `${local}-${crypto.randomUUID()}${EMAIL_DOMAIN}` },
  });
  const account = await dbClient.account.create({
    data: {
      userId: user.id,
      type: "oauth",
      provider: "github",
      providerAccountId: `gh-${crypto.randomUUID()}`,
      access_token: data.access_token ?? null,
      refresh_token: data.refresh_token ?? null,
      expires_at: data.expires_at ?? null,
    },
  });
  return { user, account };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Resolves once a transaction waits on the GitHub token lock of `accountId`.
async function waitForLockWaiter(accountId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const rows = await dbClient.$queryRaw<Array<{ waiting: bigint }>>`
      SELECT count(*) AS waiting FROM pg_locks
      WHERE locktype = 'advisory'
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND classid = ${GITHUB_TOKEN_LOCK_NAMESPACE}::int::oid
        AND objid = hashtext(${accountId})::oid
        AND objsubid = 2
        AND NOT granted`;
    if (Number(rows[0]?.waiting ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no transaction waited on the GitHub token lock of ${accountId}`);
}

// Holds the GitHub token lock of `accountId` from a connection outside the app
// pool, until `release()`.
async function holdLockOutsidePool(accountId: string) {
  const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))", [
    GITHUB_TOKEN_LOCK_NAMESPACE,
    accountId,
  ]);
  return {
    async release() {
      try {
        await client.query("ROLLBACK");
      } finally {
        await client.end();
      }
    },
  };
}

describe.sequential("GitHub user-token store (real Postgres)", () => {
  beforeAll(() => {
    process.env.AUTH_SECRET ??= "db-test-auth-secret-at-least-32-characters";
  });

  afterEach(async () => {
    vi.mocked(log.warn).mockClear();
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  describe("withGithubAccountTokenLock", () => {
    it("serializes two transactions on the same account: the second starts after the first commits", async () => {
      const { account } = await seedAccount("serial");
      const events: string[] = [];
      const firstLocked = deferred();
      const gate = deferred();

      const first = withGithubAccountTokenLock(account.id, async (tx) => {
        events.push("first:locked");
        firstLocked.resolve();
        await gate.promise;
        await tx.account.update({ where: { id: account.id }, data: { scope: "written-by-first" } });
        events.push("first:done");
      });
      await firstLocked.promise;

      const second = withGithubAccountTokenLock(account.id, async (tx) => {
        events.push("second:locked");
        const row = await tx.account.findUniqueOrThrow({ where: { id: account.id } });
        return row.scope;
      });
      await waitForLockWaiter(account.id);
      expect(events).toEqual(["first:locked"]);

      gate.resolve();
      await first;
      // Under READ COMMITTED the second sees the first's write only after its commit.
      await expect(second).resolves.toBe("written-by-first");
      expect(events).toEqual(["first:locked", "first:done", "second:locked"]);
    });

    it("does not serialize transactions on different accounts", async () => {
      const one = await seedAccount("parallel-one");
      const two = await seedAccount("parallel-two");
      const gate = deferred();
      const firstLocked = deferred();

      const first = withGithubAccountTokenLock(one.account.id, async () => {
        firstLocked.resolve();
        await gate.promise;
      });
      await firstLocked.promise;

      await expect(
        withGithubAccountTokenLock(two.account.id, async () => "ran while the first held its lock")
      ).resolves.toBe("ran while the first held its lock");

      gate.resolve();
      await first;
    });

    it("fails with GithubUnavailableError when the lock does not come within lock_timeout, and runs nothing", async () => {
      const { account } = await seedAccount("lock-timeout");
      const holder = await holdLockOutsidePool(account.id);
      const fn = vi.fn(async () => "never");

      const startedAt = Date.now();
      try {
        const error: unknown = await withGithubAccountTokenLock(account.id, fn).then(
          () => null,
          (failure: unknown) => failure
        );

        expect(error).toBeInstanceOf(GithubUnavailableError);
        expect((error as GithubUnavailableError).code).toBe("github_unavailable");
        // Postgres lock_not_available, as @prisma/adapter-pg reports it.
        expect((error as GithubUnavailableError).cause).toMatchObject({
          meta: { driverAdapterError: { cause: { originalCode: "55P03" } } },
        });
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(14_000);
        expect(fn).not.toHaveBeenCalled();
      } finally {
        await holder.release();
      }
    }, 30_000);

    it("fails with GithubUnavailableError when the transaction cannot start within maxWait, and runs nothing", async () => {
      const one = await seedAccount("pool-one");
      const two = await seedAccount("pool-two");
      const three = await seedAccount("pool-three");
      const gate = deferred();
      const locked = [deferred(), deferred()];

      // Both pool connections stay in an open transaction until the gate opens.
      const holders = [one, two].map(({ account }, index) =>
        withGithubAccountTokenLock(account.id, async () => {
          locked[index]!.resolve();
          await gate.promise;
        })
      );
      await Promise.all(locked.map(({ promise }) => promise));
      const fn = vi.fn(async () => "never");

      try {
        const error: unknown = await withGithubAccountTokenLock(three.account.id, fn).then(
          () => null,
          (failure: unknown) => failure
        );

        expect(error).toBeInstanceOf(GithubUnavailableError);
        // Prisma's "Unable to start a transaction in the given time".
        expect((error as GithubUnavailableError).cause).toMatchObject({ code: "P2028" });
        expect(fn).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
        await Promise.all(holders);
      }
    }, 20_000);

    it("passes through what the callback throws, and rolls its writes back", async () => {
      const { account } = await seedAccount("callback-error");

      await expect(
        withGithubAccountTokenLock(account.id, async (tx) => {
          await tx.account.update({ where: { id: account.id }, data: { scope: "rolled-back" } });
          throw new Error("callback failed");
        })
      ).rejects.toThrow("callback failed");

      const row = await dbClient.account.findUniqueOrThrow({ where: { id: account.id } });
      expect(row.scope).toBeNull();
    });
  });

  describe("persistGithubSignInTokens", () => {
    it("writes the sign-in tokens encrypted, with expires_at in epoch seconds", async () => {
      const { user, account } = await seedAccount("persist", {
        access_token: encryptOAuthToken("gho_old"),
        refresh_token: encryptOAuthToken("ghr_old"),
        expires_at: 1_800_000_000,
      });

      await persistGithubSignInTokens({
        userId: user.id,
        providerAccountId: account.providerAccountId,
        access_token: "gho_new",
        refresh_token: "ghr_new",
        expires_at: 1_900_000_000,
      });

      const row = await dbClient.account.findUniqueOrThrow({ where: { id: account.id } });
      expect(row.access_token).toMatch(/^v2:/);
      expect(row.refresh_token).toMatch(/^v2:/);
      expect(decryptOAuthToken(row.access_token!)).toBe("gho_new");
      expect(decryptOAuthToken(row.refresh_token!)).toBe("ghr_new");
      expect(row.expires_at).toBe(1_900_000_000);
      expect(row.id_token).toBeNull();
    });

    it("clears the refresh token and the expiry when the sign-in brings none", async () => {
      const { user, account } = await seedAccount("no-expiry", {
        access_token: encryptOAuthToken("gho_old"),
        refresh_token: encryptOAuthToken("ghr_old"),
        expires_at: 1_800_000_000,
      });

      await persistGithubSignInTokens({
        userId: user.id,
        providerAccountId: account.providerAccountId,
        access_token: "gho_without_expiry",
      });

      const row = await dbClient.account.findUniqueOrThrow({ where: { id: account.id } });
      expect(decryptOAuthToken(row.access_token!)).toBe("gho_without_expiry");
      expect(row.refresh_token).toBeNull();
      expect(row.expires_at).toBeNull();
    });

    it("creates no row for an identity that is not linked", async () => {
      const user = await dbClient.user.create({
        data: { email: `unlinked-${crypto.randomUUID()}${EMAIL_DOMAIN}` },
      });

      await persistGithubSignInTokens({
        userId: user.id,
        providerAccountId: "gh-not-linked",
        access_token: "gho_new",
        refresh_token: "ghr_new",
        expires_at: 1_900_000_000,
      });

      expect(await dbClient.account.count({ where: { userId: user.id } })).toBe(0);
    });

    it("does not write on a row that belongs to another user", async () => {
      const { account } = await seedAccount("owner", {
        access_token: encryptOAuthToken("gho_owner"),
      });
      const intruder = await dbClient.user.create({
        data: { email: `intruder-${crypto.randomUUID()}${EMAIL_DOMAIN}` },
      });

      await persistGithubSignInTokens({
        userId: intruder.id,
        providerAccountId: account.providerAccountId,
        access_token: "gho_intruder",
        refresh_token: "ghr_intruder",
        expires_at: 1_900_000_000,
      });

      const row = await dbClient.account.findUniqueOrThrow({ where: { id: account.id } });
      expect(row.userId).toBe(account.userId);
      expect(decryptOAuthToken(row.access_token!)).toBe("gho_owner");
      expect(row.refresh_token).toBeNull();
      expect(row.expires_at).toBeNull();
      expect(log.warn).toHaveBeenCalledWith(
        "github_sign_in_tokens_skipped",
        expect.objectContaining({ reason: "linked_to_another_user", userId: intruder.id })
      );
    });

    it("does not recreate a row unlinked while the write waited for the lock", async () => {
      const { user, account } = await seedAccount("unlinked-in-flight", {
        access_token: encryptOAuthToken("gho_old"),
      });
      const holder = await holdLockOutsidePool(account.id);

      const write = persistGithubSignInTokens({
        userId: user.id,
        providerAccountId: account.providerAccountId,
        access_token: "gho_new",
        refresh_token: "ghr_new",
        expires_at: 1_900_000_000,
      });
      try {
        await waitForLockWaiter(account.id);
        // Settings → Connected accounts → Disconnect, while the write waits.
        await dbClient.account.delete({ where: { id: account.id } });
      } finally {
        await holder.release();
      }

      await expect(write).resolves.toBeUndefined();
      expect(await dbClient.account.count({ where: { userId: user.id } })).toBe(0);
    });
  });
});

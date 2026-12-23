/**
 * Two disconnects of one user at the same time, on a real Postgres.
 *
 * A disconnect checks that another usable sign-in method stays, then writes.
 * When the two run side by side, each must see the other's write: exactly one
 * goes through, the other gets the last-method refusal, and the user keeps one
 * way to sign in.
 *
 * A plain `Promise.all` race depends on timing. The test makes it certain: it
 * holds a lock on the user row, starts both disconnects, and waits until both
 * wait on that lock. Code that reads the state before it takes the row lock has
 * then read the state twice before either write, and both writes go through.
 *
 * Each test starts from an empty `users` table and leaves it empty: other auth
 * tests count every row.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { disconnectAccount, LastProviderError } from "@/lib/auth/connected-accounts";
import { prisma } from "@/lib/prisma";

import { dbClient } from "../setup";

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// A linked GitHub account counts as a usable sign-in method only with the
// GitHub App configured. The developer's instance config stays out of the
// test: the App is on here.
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  isGithubAppEnabled: () => true,
}));

const EMAIL_DOMAIN = "@disconnect-concurrent.test";
const USER_EMAIL = `owner${EMAIL_DOMAIN}`;
// Never compared: the test signs in with neither method.
const STORED_HASH = "$2a$04$stored-hash-the-race-never-compares";
const WAIT_FOR_WAITERS_MS = 10_000;
const POLL_MS = 10;

// A user who can sign in two ways: a password on a verified email, and GitHub.
async function createUserWithTwoMethods(): Promise<string> {
  const user = await dbClient.user.create({
    data: {
      email: USER_EMAIL,
      name: "Owner",
      password: STORED_HASH,
      emailVerified: new Date(),
      accounts: {
        create: {
          type: "oauth",
          provider: "github",
          providerAccountId: "gh-disconnect-concurrent",
        },
      },
    },
    select: { id: true },
  });
  return user.id;
}

// Backends that wait, directly or behind another waiter, on a lock the
// backend `holderPid` holds.
async function countWaitersBehind(holderPid: number): Promise<number> {
  const rows = await dbClient.$queryRaw<{ count: number }[]>`
    WITH RECURSIVE "blocked"("pid") AS (
      SELECT "pid" FROM pg_stat_activity
      WHERE ${holderPid}::int = ANY(pg_blocking_pids("pid"))
      UNION
      SELECT "activity"."pid" FROM pg_stat_activity AS "activity"
      JOIN "blocked" ON "blocked"."pid" = ANY(pg_blocking_pids("activity"."pid"))
    )
    SELECT count(*)::int AS "count" FROM "blocked"
  `;
  return rows[0]?.count ?? 0;
}

async function waitForWaiters(holderPid: number, expected: number): Promise<void> {
  const deadline = Date.now() + WAIT_FOR_WAITERS_MS;
  let waiting = await countWaitersBehind(holderPid);
  while (waiting < expected) {
    if (Date.now() > deadline) {
      throw new Error(
        `expected ${expected} disconnects to wait on the user row lock, saw ${waiting}`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    waiting = await countWaitersBehind(holderPid);
  }
}

// Starts both disconnects while this test holds the user row, and lets the
// row go only once both wait on it.
async function raceBothDisconnects(userId: string) {
  let race: Promise<PromiseSettledResult<{ disconnected: boolean }>[]> | undefined;

  await dbClient.$transaction(
    async (tx) => {
      const [holder] = await tx.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid() AS "pid"
      `;
      if (!holder) throw new Error("the lock holder has no backend pid");
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;

      race = Promise.allSettled([
        disconnectAccount(userId, "credentials"),
        disconnectAccount(userId, "github"),
      ]);

      await waitForWaiters(holder.pid, 2);
    },
    { timeout: WAIT_FOR_WAITERS_MS + 5_000 }
  );

  if (!race) throw new Error("the disconnects never started");
  return race;
}

async function storedState(userId: string) {
  const [user, githubAccounts] = await Promise.all([
    dbClient.user.findUniqueOrThrow({
      where: { id: userId },
      select: { password: true, sessionVersion: true },
    }),
    dbClient.account.count({ where: { userId, provider: "github" } }),
  ]);
  return {
    hasPassword: user.password !== null,
    hasGithub: githubAccounts > 0,
    sessionVersion: user.sessionVersion,
  };
}

describe.sequential("two concurrent disconnects of one user (real Postgres)", () => {
  beforeEach(async () => {
    expect(await dbClient.user.count()).toBe(0);
  });

  afterEach(async () => {
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("lets exactly one through and refuses the other as the last sign-in method", async () => {
    const userId = await createUserWithTwoMethods();
    const before = await storedState(userId);
    expect(before).toMatchObject({ hasPassword: true, hasGithub: true });

    const [credentials, github] = await raceBothDisconnects(userId);

    const fulfilled = [credentials, github].filter(
      (result) => result.status === "fulfilled"
    );
    const rejected = [credentials, github].filter(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    expect(fulfilled).toEqual([{ status: "fulfilled", value: { disconnected: true } }]);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(LastProviderError);

    // The refused method is the one that stays.
    const after = await storedState(userId);
    expect(after.hasPassword).toBe(credentials.status === "rejected");
    expect(after.hasGithub).toBe(github.status === "rejected");
    expect(Number(after.hasPassword) + Number(after.hasGithub)).toBe(1);
    // Only the write that went through closed the sessions.
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
  });
});

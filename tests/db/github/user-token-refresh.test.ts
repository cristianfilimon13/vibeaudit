/**
 * The GitHub user-token refresh on a real database: two reads in parallel on an
 * expired token make one refresh call, and both get the new token.
 *
 * No tx-fixture: the refresh opens its own transaction under the per-Account
 * lock. GitHub is a stubbed global fetch. It answers only after the second read
 * waits on the lock, so the test proves the lock, not a lucky timing. Each test
 * creates its own user and deletes it; the account cascades.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  decryptOAuthToken,
  encryptOAuthToken,
} from "@/lib/crypto/oauth-token-encryption";
import { getGithubUserToken } from "@/lib/github/user-token";
import { GITHUB_TOKEN_LOCK_NAMESPACE } from "@/lib/github/user-token-store";
import { prisma } from "@/lib/prisma";

import { dbClient } from "../setup";

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Fixed client credentials: the refresh never sends the instance's own.
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  validateEnv: () => ({
    GITHUB_APP_CLIENT_ID: "Iv1.db-test-client",
    GITHUB_APP_CLIENT_SECRET: "db-test-client-secret",
  }),
}));

const EMAIL_DOMAIN = "@user-token-refresh.test";
const OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";

async function seedExpiredAccount(local: string) {
  const user = await dbClient.user.create({
    data: { email: `${local}-${crypto.randomUUID()}${EMAIL_DOMAIN}` },
  });
  const account = await dbClient.account.create({
    data: {
      userId: user.id,
      type: "oauth",
      provider: "github",
      providerAccountId: `gh-${crypto.randomUUID()}`,
      access_token: encryptOAuthToken("gho_expired"),
      refresh_token: encryptOAuthToken("ghr_current"),
      expires_at: Math.floor(Date.now() / 1000) - 60,
    },
  });
  return { user, account };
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

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe.sequential("GitHub user-token refresh (real Postgres)", () => {
  beforeAll(() => {
    process.env.AUTH_SECRET ??= "db-test-auth-secret-at-least-32-characters";
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("two parallel reads of an expired token make one refresh POST and both get the new token", async () => {
    const { user, account } = await seedExpiredAccount("parallel-refresh");
    const refreshBodies: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url !== OAUTH_TOKEN_URL) throw new Error(`unexpected GitHub call: ${url}`);
        refreshBodies.push(String(init?.body));
        // GitHub answers late: the other read is waiting on the lock by then.
        await waitForLockWaiter(account.id);
        await new Promise((resolve) => setTimeout(resolve, 100));
        return new Response(
          JSON.stringify({
            access_token: "gho_refreshed",
            expires_in: 28_800,
            refresh_token: "ghr_rotated",
            refresh_token_expires_in: 15_811_200,
            token_type: "bearer",
            scope: "",
          }),
          { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }
        );
      })
    );

    const before = Math.floor(Date.now() / 1000);
    const results = await Promise.all([
      getGithubUserToken(user.id),
      getGithubUserToken(user.id),
    ]);
    const after = Math.floor(Date.now() / 1000);

    expect(results).toEqual([
      { ok: true, token: "gho_refreshed", accountId: account.id },
      { ok: true, token: "gho_refreshed", accountId: account.id },
    ]);
    expect(refreshBodies).toHaveLength(1);
    expect(new URLSearchParams(refreshBodies[0]).get("refresh_token")).toBe("ghr_current");

    const row = await dbClient.account.findUniqueOrThrow({ where: { id: account.id } });
    expect(row.access_token).toMatch(/^v2:/);
    expect(row.refresh_token).toMatch(/^v2:/);
    expect(decryptOAuthToken(row.access_token!)).toBe("gho_refreshed");
    expect(decryptOAuthToken(row.refresh_token!)).toBe("ghr_rotated");
    expect(row.expires_at).toBeGreaterThanOrEqual(before + 28_800);
    expect(row.expires_at).toBeLessThanOrEqual(after + 28_800);
  }, 30_000);
});

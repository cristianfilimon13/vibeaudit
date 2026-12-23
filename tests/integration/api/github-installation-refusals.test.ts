// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// A GitHub refusal (403, 404) or a secondary rate limit is an answer, never a
// server error. The four installation routes run the real reconcile, the real
// repository read, the real user-token path and the real Octokit, over a
// stubbed global fetch: no test reaches GitHub. Prisma is an in-memory fake.

const fake = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  type Where = Record<string, unknown>;

  function matches(row: Row, where: Where = {}): boolean {
    return Object.entries(where).every(([field, condition]) => {
      if (field === "OR") return (condition as Where[]).some((branch) => matches(row, branch));
      if (condition !== null && typeof condition === "object" && !(condition instanceof Date)) {
        const set = condition as { in?: unknown[]; notIn?: unknown[]; lt?: Date };
        if (set.in) return set.in.includes(row[field]);
        if (set.notIn) return !set.notIn.includes(row[field]);
        // SQL: NULL < x is not true.
        if (set.lt) {
          const value = row[field];
          return value instanceof Date && value.getTime() < set.lt.getTime();
        }
        return matches(row, condition as Where);
      }
      return (row[field] ?? null) === condition;
    });
  }

  let sequence = 0;

  function table(uniqueField?: string) {
    const rows: Row[] = [];
    const copy = (row: Row) => ({ ...row });
    const pick = (row: Row, select?: Record<string, boolean>) =>
      select
        ? Object.fromEntries(Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key]]))
        : copy(row);
    const insert = (data: Row) => {
      sequence += 1;
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, sequence));
      const row: Row = { id: `row-${sequence}`, createdAt: at, updatedAt: at, deletedAt: null, ...data };
      rows.push(row);
      return row;
    };
    const update = (row: Row, data: Row) => Object.assign(row, data, { updatedAt: new Date() });

    return {
      rows,
      seed: insert,
      findMany: async (args: { where?: Where; orderBy?: unknown; take?: number } = {}) =>
        rows.filter((row) => matches(row, args.where)).slice(0, args.take).map(copy),
      findFirst: async ({ where }: { where: Where }) => {
        const row = rows.find((candidate) => matches(candidate, where));
        return row ? copy(row) : null;
      },
      findUnique: async ({ where }: { where: Where }) => {
        const row = rows.find((candidate) => matches(candidate, where));
        return row ? copy(row) : null;
      },
      createMany: async ({ data }: { data: Row[] }) => {
        let count = 0;
        for (const item of data) {
          if (uniqueField && rows.some((row) => row[uniqueField] === item[uniqueField])) continue;
          insert(item);
          count += 1;
        }
        return { count };
      },
      update: async ({ where, data }: { where: Where; data: Row }) => {
        const row = rows.find((candidate) => matches(candidate, where));
        if (!row) throw new Error("Record to update not found");
        return copy(update(row, data));
      },
      updateMany: async ({ where, data }: { where: Where; data: Row }) => {
        const found = rows.filter((row) => matches(row, where));
        for (const row of found) update(row, data);
        return { count: found.length };
      },
      updateManyAndReturn: async ({
        where,
        data,
        select,
      }: {
        where: Where;
        data: Row;
        select?: Record<string, boolean>;
      }) => {
        const found = rows.filter((row) => matches(row, where));
        for (const row of found) update(row, data);
        return found.map((row) => pick(row, select));
      },
    };
  }

  const githubInstallation = table("installationId");
  const project = table();
  const account = table();

  return {
    githubInstallation,
    project,
    account,
    reset() {
      sequence = 0;
      githubInstallation.rows.length = 0;
      project.rows.length = 0;
      account.rows.length = 0;
    },
    snapshot() {
      return structuredClone({ installations: githubInstallation.rows, projects: project.rows });
    },
  };
});

vi.mock("@/lib/prisma", () => {
  const client = {
    githubInstallation: fake.githubInstallation,
    project: fake.project,
    account: fake.account,
  };
  return {
    prisma: { ...client, $transaction: async (fn: (tx: typeof client) => unknown) => fn(client) },
  };
});

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  isGithubAppEnabled: () => true,
}));

const mockSendSourceDisconnectedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-source-disconnected-email", () => ({
  sendSourceDisconnectedEmail: (...args: unknown[]) => mockSendSourceDisconnectedEmail(...args),
}));

const mockLog = vi.hoisted(() => ({
  apiCall: vi.fn(),
  apiError: vi.fn(),
  auth: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({ log: mockLog }));
vi.mock("@/lib/crypto/token-encryption", () => ({ maskToken: () => "ghu_***" }));

import { GET as GET_CALLBACK } from "@/app/api/integrations/github/callback/route";
import { GET as GET_INSTALLATIONS } from "@/app/api/integrations/github/installations/route";
import { GET as GET_REPOSITORIES } from "@/app/api/integrations/github/installations/[id]/repositories/route";
import { POST as POST_SYNC } from "@/app/api/integrations/github/installations/sync/route";
import { encryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";

const USER = "user-1";
// The callback redirects to the instance URL; every request here comes in on it.
const ORIGIN = "http://localhost";
const ORIGINAL_AUTH_URL = process.env.AUTH_URL;
const AUTH_SECRET = "test-auth-secret-value-for-hkdf-derivation";
const ORIGINAL_AUTH_SECRET = process.env.AUTH_SECRET;
// Quota left: only the status and the message say what happened.
const HEADERS = { "content-type": "application/json; charset=utf-8", "x-ratelimit-remaining": "4987" };

const ACME = { id: 111, account: { id: 501, login: "acme", type: "Organization" } };
const OCTOCAT = { id: 222, account: { id: 502, login: "octocat", type: "User" } };
const TOOL = { id: 2001, full_name: "octocat/tool", default_branch: "main", private: true };

type Answer = { status: number; message: string };

const REFUSALS: Array<[string, Answer]> = [
  ["a 403 (SAML enforcement)", { status: 403, message: "Resource protected by organization SAML enforcement." }],
  ["a 404", { status: 404, message: "Not Found" }],
];
const SECONDARY_RATE_LIMIT: Answer = {
  status: 403,
  message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
};
const EVERY_ANSWER: Array<[string, Answer]> = [
  ...REFUSALS,
  ["a secondary rate limit", SECONDARY_RATE_LIMIT],
];

function answer({ status, message }: Answer): Response {
  return new Response(JSON.stringify({ message }), { status, headers: HEADERS });
}

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: HEADERS });
}

/** GitHub for the user's token. `installations` or `repositories` of ACME answer `failure`. */
function stubGithub(failure: { on: "installations" | "repositories"; answer: Answer }) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    let response: Response;
    if (url.pathname === "/user/installations") {
      response =
        failure.on === "installations"
          ? answer(failure.answer)
          : ok({ total_count: 2, installations: [ACME, OCTOCAT] });
    } else if (url.pathname === `/user/installations/${ACME.id}/repositories`) {
      response = failure.on === "repositories" ? answer(failure.answer) : ok({ total_count: 0, repositories: [] });
    } else if (url.pathname === `/user/installations/${OCTOCAT.id}/repositories`) {
      response = ok({ total_count: 1, repositories: [TOOL] });
    } else {
      response = answer({ status: 404, message: "Not Found" });
    }
    Object.defineProperty(response, "url", { value: url.href });
    return response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function seedOwnedAcme(data: { repositoriesSyncedAt: Date | null; repositories?: unknown[] }) {
  return fake.githubInstallation.seed({
    installationId: BigInt(ACME.id),
    accountLogin: "acme",
    accountType: "Organization",
    accountId: 501n,
    userId: USER,
    repositories: [],
    suspendedAt: null,
    ...data,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.reset();
  process.env.AUTH_SECRET = AUTH_SECRET;
  process.env.AUTH_URL = ORIGIN;
  mockAuth.mockResolvedValue({ user: { id: USER } });
  mockSendSourceDisconnectedEmail.mockResolvedValue({ skipped: false });
  fake.account.seed({
    userId: USER,
    provider: "github",
    access_token: encryptOAuthToken("ghu_user_token"),
    refresh_token: null,
    expires_at: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (ORIGINAL_AUTH_SECRET === undefined) {
    delete process.env.AUTH_SECRET;
  } else {
    process.env.AUTH_SECRET = ORIGINAL_AUTH_SECRET;
  }
  if (ORIGINAL_AUTH_URL === undefined) {
    delete process.env.AUTH_URL;
  } else {
    process.env.AUTH_URL = ORIGINAL_AUTH_URL;
  }
});

function expectNoServerError() {
  expect(mockLog.error).not.toHaveBeenCalled();
}

describe("GitHub answers the installation list with a refusal or a secondary rate limit", () => {
  it.each(REFUSALS)("POST /sync answers 409 github_access_lost on %s, without a write", async (_label, refusal) => {
    stubGithub({ on: "installations", answer: refusal });
    const before = fake.snapshot();

    const res = await POST_SYNC();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "github_access_lost" });
    expect(fake.snapshot()).toEqual(before);
    expectNoServerError();
  });

  it("POST /sync answers 503 github_unavailable on a secondary rate limit", async () => {
    stubGithub({ on: "installations", answer: SECONDARY_RATE_LIMIT });

    const res = await POST_SYNC();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "github_unavailable" });
    expectNoServerError();
  });

  it.each(EVERY_ANSWER)("GET /installations stays 200 with the local list on %s", async (_label, failure) => {
    stubGithub({ on: "installations", answer: failure });

    const res = await GET_INSTALLATIONS();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ installations: [], githubAccount: "linked", skippedOwnedByOther: 0 });
    expectNoServerError();
  });

  it.each([
    [REFUSALS[0][0], REFUSALS[0][1], "installation_not_visible"],
    [REFUSALS[1][0], REFUSALS[1][1], "installation_not_visible"],
    ["a secondary rate limit", SECONDARY_RATE_LIMIT, "github_unavailable"],
  ] as const)("the callback redirects to Settings on %s", async (_label, failure, code) => {
    stubGithub({ on: "installations", answer: failure });

    const res = await GET_CALLBACK(
      new NextRequest(`${ORIGIN}/api/integrations/github/callback?installation_id=${ACME.id}`)
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/settings?github=${code}#integrations`);
    expectNoServerError();
  });
});

describe("GitHub answers one installation's repository list with a refusal or a secondary rate limit", () => {
  it("POST /sync still syncs the other installation when the list answers a 403; the refused one has no list", async () => {
    stubGithub({ on: "repositories", answer: REFUSALS[0][1] });

    const res = await POST_SYNC();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.skippedOwnedByOther).toBe(0);
    expect(body.installations).toEqual([
      expect.objectContaining({ installationId: "111", repositoriesSyncedAt: null }),
      expect.objectContaining({ installationId: "222", repositoriesSyncedAt: expect.any(String) }),
    ]);
    expectNoServerError();
  });

  it("POST /sync still syncs the other installation when the list answers a 404", async () => {
    stubGithub({ on: "repositories", answer: REFUSALS[1][1] });

    const res = await POST_SYNC();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({
      installations: [expect.objectContaining({ installationId: "222" })],
      skippedOwnedByOther: 0,
    });
    expectNoServerError();
  });

  it("POST /sync drops the cached list of the user's own installation on a 404; the picker then answers 409", async () => {
    const cached = [{ id: "3001", nameWithOwner: "acme/api", defaultBranch: "main", private: true }];
    const row = seedOwnedAcme({ repositoriesSyncedAt: new Date("2026-01-01T00:00:00Z"), repositories: cached });
    stubGithub({ on: "repositories", answer: REFUSALS[1][1] });

    const sync = await POST_SYNC();

    expect(sync.status).toBe(200);
    expect(fake.githubInstallation.rows.find((candidate) => candidate.id === row.id)).toMatchObject({
      userId: USER,
      deletedAt: null,
      repositories: [],
      repositoriesSyncedAt: null,
    });

    // The picker opens without `refresh`: it must ask GitHub, never serve the
    // list GitHub just refused.
    const res = await GET_REPOSITORIES(
      new NextRequest(`${ORIGIN}/api/integrations/github/installations/${row.id}/repositories`),
      { params: Promise.resolve({ id: row.id as string }) }
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "github_access_lost" });
    expectNoServerError();
  });

  it("POST /sync answers 503 github_unavailable on a secondary rate limit, without a write", async () => {
    stubGithub({ on: "repositories", answer: SECONDARY_RATE_LIMIT });
    const before = fake.snapshot();

    const res = await POST_SYNC();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "github_unavailable" });
    expect(fake.snapshot()).toEqual(before);
    expectNoServerError();
  });

  it.each(EVERY_ANSWER)("GET /installations stays 200 on %s", async (_label, failure) => {
    stubGithub({ on: "repositories", answer: failure });

    const res = await GET_INSTALLATIONS();

    expect(res.status).toBe(200);
    expectNoServerError();
  });

  it.each([
    [REFUSALS[0][0], REFUSALS[0][1], "/projects/new"],
    [REFUSALS[1][0], REFUSALS[1][1], "/settings?github=installation_not_visible#integrations"],
    ["a secondary rate limit", SECONDARY_RATE_LIMIT, "/settings?github=github_unavailable#integrations"],
  ] as const)("the callback for that installation redirects on %s", async (_label, failure, location) => {
    stubGithub({ on: "repositories", answer: failure });

    const res = await GET_CALLBACK(
      new NextRequest(
        `${ORIGIN}/api/integrations/github/callback?installation_id=${ACME.id}&state=%2Fprojects%2Fnew`
      )
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`${ORIGIN}${location}`);
    expectNoServerError();
  });

  it.each([
    [REFUSALS[0][0], 409, "github_access_lost", REFUSALS[0][1]],
    [REFUSALS[1][0], 409, "github_access_lost", REFUSALS[1][1]],
    ["a secondary rate limit", 503, "github_unavailable", SECONDARY_RATE_LIMIT],
  ] as const)(
    "GET /installations/[id]/repositories answers %s with %i %s and keeps no list",
    async (_label, status, error, failure) => {
      const row = seedOwnedAcme({ repositoriesSyncedAt: null });
      stubGithub({ on: "repositories", answer: failure });
      const before = fake.snapshot();

      const res = await GET_REPOSITORIES(
        new NextRequest(`${ORIGIN}/api/integrations/github/installations/${row.id}/repositories?refresh=1`),
        { params: Promise.resolve({ id: row.id as string }) }
      );

      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error });
      expect(fake.snapshot()).toEqual(before);
      expectNoServerError();
    }
  );
});

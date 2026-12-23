// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The read side of the GitHub user token: one place gives a valid user-to-server
// token, refreshes it under the per-Account lock, and retries a call once after a
// 401. No test reaches GitHub: the global fetch is stubbed, Prisma is mocked, and
// the lock runs its callback on a fake transaction.

const mocks = vi.hoisted(() => ({
  accountFindUnique: vi.fn(),
  txAccountFindUnique: vi.fn(),
  txAccountUpdate: vi.fn(),
  withGithubAccountTokenLock: vi.fn(),
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    apiError: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { account: { findUnique: mocks.accountFindUnique } },
}));
vi.mock("@/lib/github/user-token-store", () => ({
  withGithubAccountTokenLock: mocks.withGithubAccountTokenLock,
}));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    GITHUB_APP_CLIENT_ID: "Iv1.test-client",
    GITHUB_APP_CLIENT_SECRET: "test-client-secret",
  }),
}));
vi.mock("@/lib/logger", () => ({ log: mocks.log }));
vi.mock("@/lib/crypto/token-encryption", () => ({ maskToken: () => "gho_***" }));

import type { Octokit } from "@octokit/rest";

import {
  decryptOAuthToken,
  encryptOAuthToken,
} from "@/lib/crypto/oauth-token-encryption";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import {
  getGithubAccountState,
  getGithubUserToken,
  withGithubUserOctokit,
} from "@/lib/github/user-token";

const OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";
const API_USER_URL = "https://api.github.com/user";
const NOW_MS = Date.UTC(2026, 11, 6, 12, 0, 0);
const NOW_S = NOW_MS / 1000;
const USER_ID = "user-1";
const ACCOUNT_ID = "account-1";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const encoder = new TextEncoder();

type AccountRow = {
  id: string;
  access_token: string | null;
  refresh_token: string | null;
  expires_at: number | null;
};

const fakeTx = {
  account: {
    findUnique: mocks.txAccountFindUnique,
    update: mocks.txAccountUpdate,
  },
};

function accountRow(overrides: Partial<AccountRow> = {}): AccountRow {
  return {
    id: ACCOUNT_ID,
    access_token: encryptOAuthToken("gho_old"),
    refresh_token: encryptOAuthToken("ghr_old"),
    expires_at: NOW_S + 60 * 60,
    ...overrides,
  };
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** 200 headers at once, then a body that never ends. */
function stalledBody(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"access_token":"gho_'));
    },
  });
  return new Response(body, { status: 200, headers: JSON_HEADERS });
}

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function stubFetch(handler: Handler) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(urlOf(input), init)
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function callsTo(fetchMock: ReturnType<typeof stubFetch>, url: string) {
  return fetchMock.mock.calls.filter(([input]) => urlOf(input).startsWith(url));
}

function authorizationOf(init?: RequestInit): string | null {
  return new Headers(init?.headers).get("authorization");
}

const NEW_PAIR = {
  access_token: "gho_new",
  expires_in: 28_800,
  refresh_token: "ghr_new",
  refresh_token_expires_in: 15_811_200,
  token_type: "bearer",
  scope: "",
};

/** GitHub: the OAuth refresh answers `refresh`; GET /user accepts only `validToken`. */
function githubStub(opts: {
  refresh?: () => Response | Promise<Response>;
  validToken?: string;
}) {
  return stubFetch((url, init) => {
    if (url === OAUTH_TOKEN_URL) {
      if (!opts.refresh) throw new Error("unexpected refresh call");
      return opts.refresh();
    }
    if (url.startsWith(API_USER_URL)) {
      if (opts.validToken && authorizationOf(init) === `token ${opts.validToken}`) {
        return json({ login: "octocat" });
      }
      return json({ message: "Bad credentials" }, 401);
    }
    throw new Error(`unexpected GitHub call: ${url}`);
  });
}

async function readLogin(octokit: Octokit): Promise<string> {
  const response = await octokit.request("GET /user");
  return (response.data as { login: string }).login;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW_MS);
  mocks.withGithubAccountTokenLock.mockImplementation(
    async (_accountId: string, fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx)
  );
  mocks.txAccountUpdate.mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("getGithubUserToken", () => {
  it("reads the GitHub Account by the userId_provider key", async () => {
    mocks.accountFindUnique.mockResolvedValueOnce(accountRow());
    stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await getGithubUserToken(USER_ID);

    expect(mocks.accountFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_provider: { userId: USER_ID, provider: "github" } },
      })
    );
  });

  it("returns github_not_linked when the user has no GitHub Account", async () => {
    mocks.accountFindUnique.mockResolvedValueOnce(null);
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
      ok: false,
      reason: "github_not_linked",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.withGithubAccountTokenLock).not.toHaveBeenCalled();
  });

  it.each([
    ["expires in an hour", NOW_S + 60 * 60],
    ["expires in 5 min and 1 s", NOW_S + 5 * 60 + 1],
    ["never expires (App without token expiry)", null],
  ])("returns the stored token without a GitHub call when it %s", async (_label, expiresAt) => {
    mocks.accountFindUnique.mockResolvedValueOnce(accountRow({ expires_at: expiresAt }));
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
      ok: true,
      token: "gho_old",
      accountId: ACCOUNT_ID,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.withGithubAccountTokenLock).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", null],
    ["not in the v2 format", "gho_plaintext_token"],
    ["not decryptable", "v2:bm90LWEtcmVhbC1jaXBoZXJ0ZXh0LXZhbHVlLWF0LWFsbA=="],
  ])(
    "returns github_reauth_required when the access token is %s, and logs no token value",
    async (_label, stored) => {
      mocks.accountFindUnique.mockResolvedValueOnce(accountRow({ access_token: stored }));
      const fetchMock = stubFetch(() => {
        throw new Error("no GitHub call expected");
      });

      await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
        ok: false,
        reason: "github_reauth_required",
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mocks.withGithubAccountTokenLock).not.toHaveBeenCalled();
      expect(mocks.log.warn).toHaveBeenCalledWith(
        "github_user_token_unreadable",
        expect.objectContaining({ userId: USER_ID, accountId: ACCOUNT_ID })
      );
      if (stored) {
        expect(JSON.stringify(mocks.log.warn.mock.calls)).not.toContain(stored);
      }
    }
  );

  it("refreshes a token that expires within 5 minutes: one POST, the new pair written encrypted", async () => {
    const row = accountRow({ expires_at: NOW_S + 2 * 60 });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = githubStub({ refresh: () => json(NEW_PAIR) });

    await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
      ok: true,
      token: "gho_new",
      accountId: ACCOUNT_ID,
    });

    expect(mocks.withGithubAccountTokenLock).toHaveBeenCalledTimes(1);
    expect(mocks.withGithubAccountTokenLock).toHaveBeenCalledWith(
      ACCOUNT_ID,
      expect.any(Function)
    );
    expect(mocks.txAccountFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ACCOUNT_ID } })
    );

    const refreshCalls = callsTo(fetchMock, OAUTH_TOKEN_URL);
    expect(refreshCalls).toHaveLength(1);
    const init = refreshCalls[0]![1];
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("accept")).toBe("application/json");
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      grant_type: "refresh_token",
      client_id: "Iv1.test-client",
      client_secret: "test-client-secret",
      refresh_token: "ghr_old",
    });

    expect(mocks.txAccountUpdate).toHaveBeenCalledTimes(1);
    const update = mocks.txAccountUpdate.mock.calls[0]![0] as {
      where: { id: string };
      data: { access_token: string; refresh_token: string; expires_at: number };
    };
    expect(update.where).toEqual({ id: ACCOUNT_ID });
    expect(update.data.access_token).toMatch(/^v2:/);
    expect(update.data.refresh_token).toMatch(/^v2:/);
    expect(decryptOAuthToken(update.data.access_token)).toBe("gho_new");
    expect(decryptOAuthToken(update.data.refresh_token)).toBe("ghr_new");
    expect(update.data.expires_at).toBe(NOW_S + 28_800);
  });

  it("refreshes a token that has already expired", async () => {
    const row = accountRow({ expires_at: NOW_S - 60 });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = githubStub({ refresh: () => json(NEW_PAIR) });

    await expect(getGithubUserToken(USER_ID)).resolves.toMatchObject({
      ok: true,
      token: "gho_new",
    });
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(1);
  });

  it("writes refresh_token and expires_at as null when GitHub sends neither", async () => {
    const row = accountRow({ expires_at: NOW_S - 60 });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    githubStub({ refresh: () => json({ access_token: "gho_new", token_type: "bearer" }) });

    await expect(getGithubUserToken(USER_ID)).resolves.toMatchObject({
      ok: true,
      token: "gho_new",
    });
    const update = mocks.txAccountUpdate.mock.calls[0]![0] as {
      data: { access_token: string; refresh_token: string | null; expires_at: number | null };
    };
    expect(decryptOAuthToken(update.data.access_token)).toBe("gho_new");
    expect(update.data.refresh_token).toBeNull();
    expect(update.data.expires_at).toBeNull();
  });

  it("clears the refresh token on bad_refresh_token, in the lock, and returns github_reauth_required", async () => {
    const row = accountRow({ expires_at: NOW_S - 60 });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = githubStub({
      refresh: () =>
        json({
          error: "bad_refresh_token",
          error_description: "The refresh token passed is incorrect or expired.",
        }),
    });

    await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
      ok: false,
      reason: "github_reauth_required",
    });
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(1);
    expect(mocks.txAccountUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.txAccountUpdate).toHaveBeenCalledWith({
      where: { id: ACCOUNT_ID },
      data: { refresh_token: null },
    });
  });

  // ADR-16: only an expired token without a refresh token needs a new sign-in.
  it("returns a token that expires within 5 minutes and has no refresh token, until it expires", async () => {
    const row = accountRow({ expires_at: NOW_S + 2 * 60, refresh_token: null });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
      ok: true,
      token: "gho_old",
      accountId: ACCOUNT_ID,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
  });

  it("returns github_reauth_required for a token that expires this second and has no refresh token", async () => {
    const row = accountRow({ expires_at: NOW_S, refresh_token: null });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
      ok: false,
      reason: "github_reauth_required",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns github_reauth_required without a GitHub call when there is no refresh token", async () => {
    const row = accountRow({ expires_at: NOW_S - 60, refresh_token: null });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
      ok: false,
      reason: "github_reauth_required",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
  });

  it("uses the pair another process wrote while this one waited for the lock", async () => {
    mocks.accountFindUnique.mockResolvedValueOnce(accountRow({ expires_at: NOW_S - 60 }));
    mocks.txAccountFindUnique.mockResolvedValueOnce(
      accountRow({
        access_token: encryptOAuthToken("gho_from_other_process"),
        refresh_token: encryptOAuthToken("ghr_from_other_process"),
        expires_at: NOW_S + 28_800,
      })
    );
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
      ok: true,
      token: "gho_from_other_process",
      accountId: ACCOUNT_ID,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
  });

  it("returns github_not_linked when the row is gone once the lock comes", async () => {
    mocks.accountFindUnique.mockResolvedValueOnce(accountRow({ expires_at: NOW_S - 60 }));
    mocks.txAccountFindUnique.mockResolvedValueOnce(null);
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await expect(getGithubUserToken(USER_ID)).resolves.toEqual({
      ok: false,
      reason: "github_not_linked",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
  });

  it("rejectedToken refreshes the refused token although it has not expired", async () => {
    const row = accountRow({ expires_at: NOW_S + 60 * 60 });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = githubStub({ refresh: () => json(NEW_PAIR) });

    await expect(getGithubUserToken(USER_ID, { rejectedToken: "gho_old" })).resolves.toEqual({
      ok: true,
      token: "gho_new",
      accountId: ACCOUNT_ID,
    });
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(1);
    expect(mocks.txAccountUpdate).toHaveBeenCalledTimes(1);
  });

  it("rejectedToken uses the token another process wrote after the refused one", async () => {
    mocks.accountFindUnique.mockResolvedValueOnce(accountRow({ expires_at: NOW_S + 60 * 60 }));
    mocks.txAccountFindUnique.mockResolvedValueOnce(
      accountRow({
        access_token: encryptOAuthToken("gho_from_other_process"),
        expires_at: NOW_S + 28_800,
      })
    );
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await expect(getGithubUserToken(USER_ID, { rejectedToken: "gho_old" })).resolves.toEqual({
      ok: true,
      token: "gho_from_other_process",
      accountId: ACCOUNT_ID,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["a 5xx", () => json({ message: "Server Error" }, 502)],
    ["a 4xx", () => json({ message: "Not Found" }, 404)],
    ["another OAuth error", () => json({ error: "incorrect_client_credentials" })],
    ["a 200 without an access token", () => json({ token_type: "bearer" })],
    [
      "a transport failure",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])(
    "fails with GithubUnavailableError on %s, writes nothing and does not retry",
    async (_label, refresh) => {
      const row = accountRow({ expires_at: NOW_S - 60 });
      mocks.accountFindUnique.mockResolvedValueOnce(row);
      mocks.txAccountFindUnique.mockResolvedValueOnce(row);
      const fetchMock = githubStub({ refresh });

      await expect(getGithubUserToken(USER_ID)).rejects.toBeInstanceOf(GithubUnavailableError);
      expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(1);
      expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
    }
  );

  it("fails with GithubUnavailableError when the response body blocks past the deadline, and writes nothing", async () => {
    const row = accountRow({ expires_at: NOW_S - 60 });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = githubStub({ refresh: () => stalledBody() });

    await expect(
      getGithubUserToken(USER_ID, { signal: AbortSignal.timeout(100) })
    ).rejects.toBeInstanceOf(GithubUnavailableError);
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(1);
    expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
  });

  it("passes the caller's signal to the refresh call", async () => {
    const row = accountRow({ expires_at: NOW_S - 60 });
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const controller = new AbortController();
    controller.abort();
    const fetchMock = githubStub({ refresh: () => json(NEW_PAIR) });

    await expect(
      getGithubUserToken(USER_ID, { signal: controller.signal })
    ).rejects.toBeInstanceOf(GithubUnavailableError);
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(1);
    expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
  });
});

describe("withGithubUserOctokit", () => {
  it("returns the value of fn on the stored token, without a refresh", async () => {
    mocks.accountFindUnique.mockResolvedValue(accountRow());
    const fetchMock = githubStub({ validToken: "gho_old" });
    const fn = vi.fn(readLogin);

    await expect(withGithubUserOctokit(USER_ID, fn)).resolves.toEqual({
      ok: true,
      value: "octocat",
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(0);
    expect(mocks.withGithubAccountTokenLock).not.toHaveBeenCalled();
  });

  it("after a 401, forces one refresh and retries fn once with the new token", async () => {
    const row = accountRow();
    mocks.accountFindUnique.mockResolvedValue(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = githubStub({ refresh: () => json(NEW_PAIR), validToken: "gho_new" });
    const fn = vi.fn(readLogin);

    await expect(withGithubUserOctokit(USER_ID, fn)).resolves.toEqual({
      ok: true,
      value: "octocat",
    });

    expect(fn).toHaveBeenCalledTimes(2);
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(1);
    const apiCalls = callsTo(fetchMock, API_USER_URL);
    expect(apiCalls.map(([, init]) => authorizationOf(init))).toEqual([
      "token gho_old",
      "token gho_new",
    ]);
    // The token was not expired: only the forced refresh took the lock.
    expect(mocks.withGithubAccountTokenLock).toHaveBeenCalledTimes(1);
  });

  // Another process refreshed T1 to T2 while fn ran on T1. A second refresh would
  // rotate the refresh token again and void the T2 the other process just got.
  it("after a 401, uses the token another process wrote while fn ran, without a second refresh", async () => {
    const replaced = encryptOAuthToken("gho_from_other_process");
    mocks.accountFindUnique
      .mockResolvedValueOnce(accountRow())
      .mockResolvedValue(accountRow({ access_token: replaced, expires_at: NOW_S + 28_800 }));
    mocks.txAccountFindUnique.mockResolvedValue(
      accountRow({ access_token: replaced, expires_at: NOW_S + 28_800 })
    );
    const fetchMock = githubStub({ validToken: "gho_from_other_process" });
    const fn = vi.fn(readLogin);

    await expect(withGithubUserOctokit(USER_ID, fn)).resolves.toEqual({
      ok: true,
      value: "octocat",
    });

    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(0);
    expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
    expect(callsTo(fetchMock, API_USER_URL).map(([, init]) => authorizationOf(init))).toEqual([
      "token gho_old",
      "token gho_from_other_process",
    ]);
  });

  it("after a 401 on a token without a refresh token, returns github_reauth_required without a retry", async () => {
    const row = accountRow({ expires_at: NOW_S + 2 * 60, refresh_token: null });
    mocks.accountFindUnique.mockResolvedValue(row);
    mocks.txAccountFindUnique.mockResolvedValue(row);
    const fetchMock = githubStub({});
    const fn = vi.fn(readLogin);

    await expect(withGithubUserOctokit(USER_ID, fn)).resolves.toEqual({
      ok: false,
      reason: "github_reauth_required",
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(0);
  });

  it("returns github_reauth_required when the retry gets a 401 again", async () => {
    const row = accountRow();
    mocks.accountFindUnique.mockResolvedValue(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = githubStub({ refresh: () => json(NEW_PAIR) });
    const fn = vi.fn(readLogin);

    await expect(withGithubUserOctokit(USER_ID, fn)).resolves.toEqual({
      ok: false,
      reason: "github_reauth_required",
    });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(1);
  });

  it("returns github_reauth_required without a retry when the forced refresh is refused", async () => {
    const row = accountRow();
    mocks.accountFindUnique.mockResolvedValue(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    githubStub({ refresh: () => json({ error: "bad_refresh_token" }) });
    const fn = vi.fn(readLogin);

    await expect(withGithubUserOctokit(USER_ID, fn)).resolves.toEqual({
      ok: false,
      reason: "github_reauth_required",
    });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("returns the token failure without calling fn", async () => {
    mocks.accountFindUnique.mockResolvedValue(null);
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });
    const fn = vi.fn(readLogin);

    await expect(withGithubUserOctokit(USER_ID, fn)).resolves.toEqual({
      ok: false,
      reason: "github_not_linked",
    });
    expect(fn).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes any other error of fn through unchanged, without a refresh", async () => {
    mocks.accountFindUnique.mockResolvedValue(accountRow());
    const fetchMock = stubFetch((url) => {
      if (url.startsWith(API_USER_URL)) return json({ message: "Not Found" }, 404);
      throw new Error(`unexpected GitHub call: ${url}`);
    });
    const failure = new Error("caller failure");

    await expect(
      withGithubUserOctokit(USER_ID, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    await expect(withGithubUserOctokit(USER_ID, readLogin)).rejects.toMatchObject({
      status: 404,
    });
    expect(callsTo(fetchMock, OAUTH_TOKEN_URL)).toHaveLength(0);
    expect(mocks.withGithubAccountTokenLock).not.toHaveBeenCalled();
  });

  it("passes a GithubUnavailableError from the forced refresh through unchanged", async () => {
    const row = accountRow();
    mocks.accountFindUnique.mockResolvedValue(row);
    mocks.txAccountFindUnique.mockResolvedValueOnce(row);
    githubStub({ refresh: () => json({ message: "Server Error" }, 503) });
    const fn = vi.fn(readLogin);

    await expect(withGithubUserOctokit(USER_ID, fn)).rejects.toBeInstanceOf(
      GithubUnavailableError
    );
    expect(fn).toHaveBeenCalledTimes(1);
    expect(mocks.txAccountUpdate).not.toHaveBeenCalled();
  });
});

describe("getGithubAccountState", () => {
  it.each<[string, AccountRow | null, string]>([
    ["no GitHub Account", null, "not_linked"],
    ["no access token", accountRow({ access_token: null }), "reauth_required"],
    [
      "an expired access token without a refresh token",
      accountRow({ expires_at: NOW_S - 1, refresh_token: null }),
      "reauth_required",
    ],
    ["a live access token", accountRow({ expires_at: NOW_S + 60 }), "linked"],
    [
      "an expired access token with a refresh token",
      accountRow({ expires_at: NOW_S - 60 }),
      "linked",
    ],
    [
      "a token without expiry and without a refresh token",
      accountRow({ expires_at: null, refresh_token: null }),
      "linked",
    ],
  ])("reads %s from the database only", async (_label, row, expected) => {
    mocks.accountFindUnique.mockResolvedValueOnce(row);
    const fetchMock = stubFetch(() => {
      throw new Error("no GitHub call expected");
    });

    await expect(getGithubAccountState(USER_ID)).resolves.toBe(expected);
    expect(mocks.accountFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_provider: { userId: USER_ID, provider: "github" } },
      })
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.withGithubAccountTokenLock).not.toHaveBeenCalled();
  });
});

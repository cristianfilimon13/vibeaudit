// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

// Every GitHub call runs through createGithubFetch. The deadline must cover the
// headers AND the whole body: @octokit/request turns a failed body read after
// 200 headers into an empty payload, and an empty installation list reads as
// drift (soft-delete, disconnect, email). No test here reaches GitHub: every
// call runs on an injected or stubbed transport.

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiError: vi.fn() },
}));
vi.mock("@/lib/crypto/token-encryption", () => ({ maskToken: () => "ghp_***" }));

import { createUserOctokit } from "@/lib/github/client";
import {
  classifyGithubFailure,
  createGithubFetch,
  GITHUB_REQUEST_DEADLINE_MS,
  GithubUnavailableError,
} from "@/lib/github/fetch-deadline";

const INSTALLATIONS_URL = "https://api.github.com/user/installations";
const SECONDARY_RATE_LIMIT_MESSAGE =
  "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.";
const SAML_MESSAGE =
  "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const encoder = new TextEncoder();

type Transport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * 200 headers at once, then a body that never ends. The transport ignores the
 * abort signal, like a stuck proxy: only the wrapper can end the call.
 */
function stalledBody(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"total_count":1,"installations":[{"id":1}'));
    },
  });
  return new Response(body, { status: 200, headers: JSON_HEADERS });
}

/**
 * Same stalled body, but the transport honors the signal the way undici does:
 * an abort errors the body stream mid-read. Octokit alone would turn that read
 * error into `data: ""`.
 */
function stalledBodyThatErrorsOnAbort(signal: AbortSignal | null | undefined): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"total_count":1,"installations":[{"id":1}'));
      signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
  });
  return new Response(body, { status: 200, headers: JSON_HEADERS });
}

function jsonResponse(status: number, data: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

/** Runs AbortSignal.timeout at `ms` while recording the deadline the code asked for. */
function shortenDeadlines(ms: number) {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  return vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(ms));
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the GitHub call to reject, but it resolved");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("createGithubFetch", () => {
  it("(a) rejects with GithubUnavailableError when 200 headers arrive but the body never ends", async () => {
    const baseFetch = vi.fn<Transport>(async () => stalledBody());
    const githubFetch = createGithubFetch({ timeoutMs: 50, baseFetch });

    const error = await rejectionOf(githubFetch(INSTALLATIONS_URL));

    expect(error).toBeInstanceOf(GithubUnavailableError);
    expect(error).toMatchObject({ code: "github_unavailable", name: "GithubUnavailableError" });
    expect((error as Error).cause).toMatchObject({ name: "TimeoutError" });
  });

  it("rejects when the transport errors the body on abort instead of handing back a short body", async () => {
    const baseFetch = vi.fn<Transport>(async (_input, init) =>
      stalledBodyThatErrorsOnAbort(init?.signal)
    );
    const githubFetch = createGithubFetch({ timeoutMs: 50, baseFetch });

    await expect(githubFetch(INSTALLATIONS_URL)).rejects.toBeInstanceOf(GithubUnavailableError);
  });

  it("rejects when the transport ignores the signal and never answers the headers", async () => {
    const baseFetch = vi.fn<Transport>(() => new Promise<Response>(() => {}));
    const githubFetch = createGithubFetch({ timeoutMs: 50, baseFetch });

    await expect(githubFetch(INSTALLATIONS_URL)).rejects.toBeInstanceOf(GithubUnavailableError);
  });

  it("returns the original response with its body still readable", async () => {
    const response = jsonResponse(200, { total_count: 0, installations: [] });
    const baseFetch = vi.fn<Transport>(async () => response);
    const githubFetch = createGithubFetch({ timeoutMs: 1_000, baseFetch });

    const result = await githubFetch(INSTALLATIONS_URL, { method: "GET" });

    expect(result).toBe(response);
    await expect(result.json()).resolves.toEqual({ total_count: 0, installations: [] });
    const init = baseFetch.mock.calls[0][1];
    expect(init?.method).toBe("GET");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("(c) gives every call its own deadline: the first call expires, the second succeeds", async () => {
    const baseFetch = vi
      .fn<Transport>()
      .mockImplementationOnce(async () => stalledBody())
      .mockImplementationOnce(async () => jsonResponse(200, { ok: true }));
    const githubFetch = createGithubFetch({ timeoutMs: 50, baseFetch });

    await expect(githubFetch(INSTALLATIONS_URL)).rejects.toBeInstanceOf(GithubUnavailableError);
    const second = await githubFetch(INSTALLATIONS_URL);

    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual({ ok: true });
    const firstSignal = baseFetch.mock.calls[0][1]?.signal;
    const secondSignal = baseFetch.mock.calls[1][1]?.signal;
    expect(firstSignal?.aborted).toBe(true);
    expect(secondSignal).not.toBe(firstSignal);
    expect(secondSignal?.aborted).toBe(false);
  });

  it("asks for a 15 s deadline on every call by default", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const baseFetch = vi.fn<Transport>(async () => jsonResponse(200, {}));
    const githubFetch = createGithubFetch({ baseFetch });

    await githubFetch(INSTALLATIONS_URL);
    await githubFetch(INSTALLATIONS_URL);

    expect(GITHUB_REQUEST_DEADLINE_MS).toBe(15_000);
    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    expect(timeoutSpy).toHaveBeenNthCalledWith(1, GITHUB_REQUEST_DEADLINE_MS);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, GITHUB_REQUEST_DEADLINE_MS);
  });

  it("ends the call when the caller's signal aborts", async () => {
    const caller = new AbortController();
    const baseFetch = vi.fn<Transport>(async () => stalledBody());
    const githubFetch = createGithubFetch({ signal: caller.signal, baseFetch });

    const pending = rejectionOf(githubFetch(INSTALLATIONS_URL));
    caller.abort(new DOMException("caller gave up", "AbortError"));
    const error = await pending;

    expect(error).toBeInstanceOf(GithubUnavailableError);
    expect((error as Error).cause).toMatchObject({ name: "AbortError" });
  });

  it("ends the call when the per-request signal aborts", async () => {
    const perRequest = new AbortController();
    const baseFetch = vi.fn<Transport>(async () => stalledBody());
    const githubFetch = createGithubFetch({ baseFetch });

    const pending = rejectionOf(githubFetch(INSTALLATIONS_URL, { signal: perRequest.signal }));
    perRequest.abort();

    await expect(pending).resolves.toBeInstanceOf(GithubUnavailableError);
  });

  it("wraps a network failure with the original error as the cause", async () => {
    const networkError = new TypeError("fetch failed");
    const baseFetch = vi.fn<Transport>(async () => {
      throw networkError;
    });
    const githubFetch = createGithubFetch({ baseFetch });

    const error = await rejectionOf(githubFetch(INSTALLATIONS_URL));

    expect(error).toBeInstanceOf(GithubUnavailableError);
    expect((error as Error).cause).toBe(networkError);
  });

  it("reads the global fetch at call time, not at creation time", async () => {
    const githubFetch = createGithubFetch({ timeoutMs: 1_000 });
    const stubbed = vi.fn<Transport>(async () => jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", stubbed);

    const response = await githubFetch(INSTALLATIONS_URL);

    expect(response.status).toBe(200);
    expect(stubbed).toHaveBeenCalledTimes(1);
  });
});

describe("(b) createUserOctokit over a body that outlives the deadline", () => {
  it("rejects GET /user/installations as unavailable instead of returning an empty list", async () => {
    const timeoutSpy = shortenDeadlines(50);
    vi.stubGlobal("fetch", vi.fn<Transport>(async () => stalledBody()));
    const octokit = createUserOctokit("ghu_user_token");

    const error = await rejectionOf(octokit.request("GET /user/installations"));

    expect(timeoutSpy).toHaveBeenCalledWith(GITHUB_REQUEST_DEADLINE_MS);
    expect(classifyGithubFailure(error)).toBe("unavailable");
  });

  it("rejects when the transport errors the body on abort (Octokit alone would read data: \"\")", async () => {
    shortenDeadlines(50);
    vi.stubGlobal(
      "fetch",
      vi.fn<Transport>(async (_input, init) => stalledBodyThatErrorsOnAbort(init?.signal))
    );
    const octokit = createUserOctokit("ghu_user_token");

    const error = await rejectionOf(octokit.request("GET /user/installations"));

    expect(classifyGithubFailure(error)).toBe("unavailable");
  });

  it("ends the call when the caller's signal aborts", async () => {
    const caller = new AbortController();
    vi.stubGlobal("fetch", vi.fn<Transport>(async () => stalledBody()));
    const octokit = createUserOctokit("ghu_user_token", { signal: caller.signal });

    const pending = rejectionOf(octokit.request("GET /user/installations"));
    caller.abort();
    const error = await pending;

    expect(classifyGithubFailure(error)).toBe("unavailable");
  });

  it("still returns a complete body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<Transport>(async () =>
        jsonResponse(200, { total_count: 1, installations: [{ id: 7 }] })
      )
    );
    const octokit = createUserOctokit("ghu_user_token");

    const response = await octokit.request("GET /user/installations");

    expect(response.data).toEqual({ total_count: 1, installations: [{ id: 7 }] });
  });
});

describe("(d) classifyGithubFailure", () => {
  function httpError(status: number, headers: Record<string, string> = {}, message?: string) {
    return Object.assign(new Error(message ?? `HTTP ${status}`), { status, response: { headers } });
  }

  it.each([
    ["a GithubUnavailableError", new GithubUnavailableError(), "unavailable"],
    [
      "a GithubUnavailableError deep in the cause chain",
      Object.assign(
        new Error("outer", {
          cause: new Error("middle", { cause: new GithubUnavailableError() }),
        }),
        { status: 500 }
      ),
      "unavailable",
    ],
    [
      "an AbortError in the cause chain, even next to a 404",
      Object.assign(new Error("outer", { cause: new DOMException("aborted", "AbortError") }), {
        status: 404,
      }),
      "unavailable",
    ],
    ["a TimeoutError", new DOMException("timed out", "TimeoutError"), "unavailable"],
    ["404", httpError(404), "not_found"],
    ["401", httpError(401), "unauthorized"],
    ["403 with x-ratelimit-remaining: 0", httpError(403, { "x-ratelimit-remaining": "0" }), "unavailable"],
    ["403 with retry-after", httpError(403, { "retry-after": "60" }), "unavailable"],
    ["403 without rate-limit headers", httpError(403, { "x-ratelimit-remaining": "4999" }), "forbidden"],
    [
      "403 secondary rate limit, message only, quota left",
      httpError(403, { "x-ratelimit-remaining": "4987" }, SECONDARY_RATE_LIMIT_MESSAGE),
      "unavailable",
    ],
    [
      "403 secondary rate limit in response.data.message only",
      Object.assign(new Error("HTTP 403"), {
        status: 403,
        response: {
          headers: { "x-ratelimit-remaining": "4987" },
          data: { message: SECONDARY_RATE_LIMIT_MESSAGE },
        },
      }),
      "unavailable",
    ],
    [
      "403 with an access message (SAML enforcement)",
      httpError(403, { "x-ratelimit-remaining": "4987" }, SAML_MESSAGE),
      "forbidden",
    ],
    ["429 without headers", httpError(429), "unavailable"],
    ["429 with retry-after", httpError(429, { "retry-after": "30" }), "unavailable"],
    ["500", httpError(500), "unavailable"],
    ["503", httpError(503), "unavailable"],
    ["another status (422)", httpError(422), "unavailable"],
    ["an error without a status", new Error("socket hang up"), "unavailable"],
    ["a non-Error value", "boom", "unavailable"],
    ["null", null, "unavailable"],
  ])("%s → %s", (_label, error, expected) => {
    expect(classifyGithubFailure(error)).toBe(expected);
  });

  // GitHub's secondary rate limit may carry neither rate-limit header; only
  // the message says it. It is a wait, not an answer about access.
  it.each([
    [403, SECONDARY_RATE_LIMIT_MESSAGE, "unavailable"],
    [429, SECONDARY_RATE_LIMIT_MESSAGE, "unavailable"],
    [403, SAML_MESSAGE, "forbidden"],
  ] as const)(
    "reads a RequestError by its message: %i %s → %s",
    async (status, message, expected) => {
      vi.stubGlobal(
        "fetch",
        vi.fn<Transport>(async () =>
          jsonResponse(
            status,
            { message, documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api" },
            { "x-ratelimit-remaining": "4987" }
          )
        )
      );
      const octokit = createUserOctokit("ghu_user_token");

      const error = await rejectionOf(octokit.request("GET /user/installations"));

      expect(classifyGithubFailure(error)).toBe(expected);
    }
  );

  it.each([
    [404, {}, "not_found"],
    [401, {}, "unauthorized"],
    [403, { "x-ratelimit-remaining": "0" }, "unavailable"],
    [403, { "retry-after": "60" }, "unavailable"],
    [403, {}, "forbidden"],
  ] as const)(
    "reads Octokit's RequestError shape: %i %j → %s",
    async (status, headers, expected) => {
      vi.stubGlobal(
        "fetch",
        vi.fn<Transport>(async () => jsonResponse(status, { message: "nope" }, headers))
      );
      const octokit = createUserOctokit("ghu_user_token");

      const error = await rejectionOf(octokit.request("GET /repos/{owner}/{repo}", {
        owner: "acme",
        repo: "widgets",
      }));

      expect(classifyGithubFailure(error)).toBe(expected);
    }
  );
});

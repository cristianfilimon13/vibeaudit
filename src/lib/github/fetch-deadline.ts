/**
 * Deadline for every GitHub HTTP call, as a fetch for Octokit's `request.fetch`.
 *
 * @octokit/request 10 has no timeout of its own: it forwards only `request.signal`
 * to fetch, so `request.timeout` is never enforced. A signal alone is not enough
 * either. When the body read fails after 200 headers, Octokit turns the read error
 * into an empty payload, and a paginated list then reads as "no items".
 *
 * The wrapper gives each call (each page, each retry) a fresh deadline signal,
 * combined with the caller's signals. It reads the whole body of a clone under
 * that signal before it hands the original response to Octokit, so a slow body
 * fails the call instead of shrinking it. Every transport failure leaves as
 * `GithubUnavailableError`.
 *
 * Dependency-free leaf module, like `errors.ts`: route handlers, workers and the
 * App client import it without pulling the logger or Prisma into their graph.
 */

export const GITHUB_REQUEST_DEADLINE_MS = 15_000;

/** GitHub did not answer in time, or the transport failed. Fail closed. */
export class GithubUnavailableError extends Error {
  readonly code = "github_unavailable" as const;

  constructor(message?: string, options?: { cause?: unknown }) {
    super(message ?? "GitHub is unavailable", options);
    this.name = "GithubUnavailableError";
  }
}

/**
 * Settles with `work`, or rejects with the signal's reason when the signal aborts
 * first. A transport that ignores the signal still ends at the deadline.
 */
function settleBeforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    // Both handlers stay attached after an abort, so a late rejection of `work`
    // is never an unhandled rejection.
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function failureMessage(deadline: AbortSignal, timeoutMs: number, combined: AbortSignal): string {
  if (deadline.aborted) return `GitHub did not answer within ${timeoutMs} ms`;
  if (combined.aborted) return "GitHub request was aborted";
  return "GitHub request failed";
}

export function createGithubFetch(opts?: {
  signal?: AbortSignal;
  timeoutMs?: number;
  baseFetch?: typeof fetch;
}): typeof fetch {
  return async function githubFetch(
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    const timeoutMs = opts?.timeoutMs ?? GITHUB_REQUEST_DEADLINE_MS;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signals: AbortSignal[] = [deadline];
    if (opts?.signal) signals.push(opts.signal);
    if (init?.signal) signals.push(init.signal);
    const signal = AbortSignal.any(signals);
    // Read at call time so a stubbed global fetch applies to an existing client.
    const baseFetch = opts?.baseFetch ?? globalThis.fetch;

    try {
      const response = await settleBeforeAbort(baseFetch(input, { ...init, signal }), signal);
      await settleBeforeAbort(response.clone().arrayBuffer(), signal);
      return response;
    } catch (error) {
      throw new GithubUnavailableError(failureMessage(deadline, timeoutMs, signal), {
        cause: error,
      });
    }
  };
}

export type GithubFailureKind = "not_found" | "forbidden" | "unauthorized" | "unavailable";

/** A deadline, an abort or a transport failure anywhere in the `cause` chain. */
function isTransportFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof GithubUnavailableError) return true;
    const name = (current as { name?: unknown }).name;
    if (name === "AbortError" || name === "TimeoutError") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function responseHeader(error: object, name: string): string | undefined {
  const headers = (error as { response?: { headers?: unknown } }).response?.headers;
  if (typeof headers !== "object" || headers === null) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && value !== undefined && value !== null) {
      return String(value);
    }
  }
  return undefined;
}

// GitHub's secondary rate limit may come without either rate-limit header, with
// quota left; only the message says it.
const SECONDARY_RATE_LIMIT = /secondary rate limit/i;

/** The message of the failure and the message GitHub sent in the body. */
function failureMessages(error: object): string[] {
  const messages: string[] = [];
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string") messages.push(message);
  const data = (error as { response?: { data?: unknown } }).response?.data;
  if (typeof data === "object" && data !== null) {
    const dataMessage = (data as { message?: unknown }).message;
    if (typeof dataMessage === "string") messages.push(dataMessage);
  }
  return messages;
}

/** GitHub's primary and secondary rate limits: no quota left, or a wait to respect. */
function isRateLimited(error: object): boolean {
  const remaining = responseHeader(error, "x-ratelimit-remaining");
  const retryAfter = responseHeader(error, "retry-after");
  if (remaining?.trim() === "0" || (retryAfter !== undefined && retryAfter.trim() !== "")) {
    return true;
  }
  return failureMessages(error).some((message) => SECONDARY_RATE_LIMIT.test(message));
}

/**
 * Maps a failed GitHub call to the one fact callers decide on. Only a 404, a 401
 * or a plain 403 says something about access; everything else (deadline, abort,
 * network, rate limit, 5xx, any other status) means GitHub could not answer.
 * A 403 is a rate limit when its headers or its message say so. Headers come from
 * `error.response.headers`, the shape of Octokit's RequestError.
 */
export function classifyGithubFailure(error: unknown): GithubFailureKind {
  if (isTransportFailure(error)) return "unavailable";
  if (typeof error !== "object" || error === null) return "unavailable";

  const status = (error as { status?: unknown }).status;
  if (typeof status !== "number") return "unavailable";
  if (status === 404) return "not_found";
  if (status === 401) return "unauthorized";
  if (status === 403) return isRateLimited(error) ? "unavailable" : "forbidden";
  // 429 (with or without rate-limit headers), 5xx and any other status.
  return "unavailable";
}

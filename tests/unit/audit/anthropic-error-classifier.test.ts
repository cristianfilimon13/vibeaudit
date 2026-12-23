import { describe, it, expect } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import {
  classifyAnthropicError,
  normalizeAnthropicKeyError,
  KeyInvalidError,
} from "@/lib/audit/anthropic-key";

// The SDK error constructors take (status, error, message, headers).
// `headers` must be a real Headers (or undefined) — it calls `.get()` on it.
function apiError(
  Ctor: new (
    status: number,
    error: unknown,
    message: string,
    headers: undefined
  ) => Anthropic.APIError,
  status: number,
  message = "boom"
): Anthropic.APIError {
  return new Ctor(status, { type: "error" }, message, undefined);
}

describe("classifyAnthropicError", () => {
  it("classifies AuthenticationError as auth, non-retryable", () => {
    const result = classifyAnthropicError(
      apiError(Anthropic.AuthenticationError, 401)
    );
    expect(result).toEqual({ kind: "auth", retryable: false, status: 401 });
  });

  it("classifies PermissionDeniedError as auth, non-retryable", () => {
    const result = classifyAnthropicError(
      apiError(Anthropic.PermissionDeniedError, 403)
    );
    expect(result.kind).toBe("auth");
    expect(result.retryable).toBe(false);
  });

  it("classifies RateLimitError as rate_limit, retryable", () => {
    const result = classifyAnthropicError(
      apiError(Anthropic.RateLimitError, 429)
    );
    expect(result).toEqual({ kind: "rate_limit", retryable: true, status: 429 });
  });

  it("classifies BadRequestError as bad_request, non-retryable", () => {
    const result = classifyAnthropicError(
      apiError(Anthropic.BadRequestError, 400)
    );
    expect(result).toEqual({ kind: "bad_request", retryable: false, status: 400 });
  });

  it("classifies a 529 APIError as overloaded, retryable", () => {
    const result = classifyAnthropicError(apiError(Anthropic.APIError, 529));
    expect(result).toEqual({ kind: "overloaded", retryable: true, status: 529 });
  });

  it("classifies APIConnectionTimeoutError as timeout, retryable", () => {
    const result = classifyAnthropicError(
      new Anthropic.APIConnectionTimeoutError({ message: "timed out" })
    );
    expect(result.kind).toBe("timeout");
    expect(result.retryable).toBe(true);
  });

  it("classifies APIConnectionError as network, retryable", () => {
    const result = classifyAnthropicError(
      new Anthropic.APIConnectionError({ message: "ECONNRESET" })
    );
    expect(result.kind).toBe("network");
    expect(result.retryable).toBe(true);
  });

  it("classifies a 500 APIError as server_error, retryable", () => {
    // A transient Anthropic 5xx must stay retryable: the pre-consolidation inline
    // retry logic in sdk-loop retried on status 500, and routing through this
    // classifier must not silently narrow that (R3 regression).
    const result = classifyAnthropicError(apiError(Anthropic.APIError, 500));
    expect(result).toEqual({ kind: "server_error", retryable: true, status: 500 });
  });

  it("classifies InternalServerError as server_error, retryable", () => {
    const result = classifyAnthropicError(
      apiError(Anthropic.InternalServerError, 503)
    );
    expect(result.kind).toBe("server_error");
    expect(result.retryable).toBe(true);
  });

  it("classifies a generic APIError with an unmapped non-5xx status as unknown, non-retryable", () => {
    const result = classifyAnthropicError(apiError(Anthropic.APIError, 418));
    expect(result).toEqual({ kind: "unknown", retryable: false, status: 418 });
  });

  it("classifies a plain Error as unknown, non-retryable", () => {
    const result = classifyAnthropicError(new Error("nope"));
    expect(result).toEqual({ kind: "unknown", retryable: false });
  });
});

describe("normalizeAnthropicKeyError", () => {
  it("returns the rejected-key copy for auth errors", () => {
    expect(
      normalizeAnthropicKeyError(apiError(Anthropic.AuthenticationError, 401))
    ).toMatch(/rejected/i);
  });

  it("returns the rate-limit copy for rate_limit errors", () => {
    expect(
      normalizeAnthropicKeyError(apiError(Anthropic.RateLimitError, 429))
    ).toMatch(/rate limit/i);
  });

  it("returns the quota copy for a 402 / quota message", () => {
    expect(
      normalizeAnthropicKeyError(apiError(Anthropic.APIError, 402, "insufficient credit balance"))
    ).toMatch(/quota/i);
  });

  it("returns the generic fallback for an unrelated error", () => {
    expect(normalizeAnthropicKeyError(new Error("weird"))).toBe(
      "Anthropic key verification failed."
    );
  });
});

describe("KeyInvalidError", () => {
  it("carries keySource=byok and the status", () => {
    const err = new KeyInvalidError(401);
    expect(err).toBeInstanceOf(Error);
    expect(err.keySource).toBe("byok");
    expect(err.status).toBe(401);
    expect(err.name).toBe("KeyInvalidError");
  });
});

import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// proxy.ts runs the Redis rate-limiter on every request — stub it so the unit
// test exercises only the requestId wiring (mirrors tests/unit/proxy.test.ts).
vi.mock("@/lib/rate-limit", () => ({
  redisRateLimit: async () => ({ limited: false, retryAfterMs: 0 }),
}));

import { proxy } from "@/proxy";
import {
  getRequestContext,
  getRequestId,
  runWithRequestContext,
} from "@/lib/request-context";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeRequest(url: string): NextRequest {
  return new NextRequest(url, { headers: {} });
}

describe("proxy requestId", () => {
  it("echoes a fresh requestId on the X-Request-Id response header", async () => {
    const response = await proxy(makeRequest("https://app.test/dashboard"));
    const id = response?.headers.get("x-request-id");
    expect(id).toBeTruthy();
    expect(id).toMatch(UUID_RE);
  });

  it("generates a distinct requestId per request", async () => {
    const a = await proxy(makeRequest("https://app.test/dashboard"));
    const b = await proxy(makeRequest("https://app.test/dashboard"));
    expect(a?.headers.get("x-request-id")).not.toBe(
      b?.headers.get("x-request-id")
    );
  });

  it("stamps the requestId on redirect responses (logged-out → login)", async () => {
    // A logged-out request to a protected route redirects; the correlation id
    // must still be present so the redirect itself is traceable.
    const response = await proxy(makeRequest("https://app.test/dashboard"));
    expect(response?.headers.get("location")).toContain("/auth/login");
    expect(response?.headers.get("x-request-id")).toMatch(UUID_RE);
  });
});

describe("request context (ALS)", () => {
  it("returns undefined outside any wrapped scope", () => {
    expect(getRequestContext()).toBeUndefined();
    expect(getRequestId()).toBeUndefined();
  });

  it("exposes the context inside runWithRequestContext", () => {
    runWithRequestContext({ requestId: "req-1", auditRunId: "run-1" }, () => {
      expect(getRequestId()).toBe("req-1");
      expect(getRequestContext()).toEqual({
        requestId: "req-1",
        auditRunId: "run-1",
      });
    });
    // Restored to undefined after the scope exits.
    expect(getRequestId()).toBeUndefined();
  });
});

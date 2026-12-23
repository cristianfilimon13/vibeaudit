import { describe, expect, it, vi } from "vitest";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";

// Importing the proxy module pulls in the Redis rate limiter. This test reads
// only `config`, so the limiter is a stub.
vi.mock("@/lib/rate-limit", () => ({ redisRateLimit: vi.fn() }));

import { config } from "@/proxy";

const runsProxy = (url: string) => unstable_doesMiddlewareMatch({ config, url });

describe("proxy matcher", () => {
  // The app icons are file-based metadata routes in src/app. The proxy sends a
  // request without a session to the login page, so an icon that the matcher
  // keeps never loads on the login page, the one page a signed-out user sees.
  it.each(["/favicon.ico", "/icon.svg", "/apple-icon.png"])("skips the %s icon", (url) => {
    expect(runsProxy(url)).toBe(false);
  });

  it.each(["/dashboard", "/auth/login", "/api/projects"])("runs on %s", (url) => {
    expect(runsProxy(url)).toBe(true);
  });
});

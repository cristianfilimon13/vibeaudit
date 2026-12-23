import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The seam between the two halves of a session: auth.config names the cookie
// Auth.js writes, and the proxy decides from that cookie whether a request is
// logged in. Each side has its own unit test against hard-coded names; this
// one feeds the name auth.config actually produces into the proxy, for every
// way an instance can configure its URL. A mismatch means every logged-in
// request bounces back to the login page.

vi.mock("@/lib/rate-limit", () => ({
  redisRateLimit: async () => ({ limited: false, retryAfterMs: 0 }),
}));

const originalEnv = process.env;

beforeEach(() => {
  vi.resetModules();
  process.env = { ...originalEnv };
  delete process.env.AUTH_URL;
  delete process.env.NEXT_PUBLIC_APP_URL;
});

afterEach(() => {
  process.env = originalEnv;
});

async function sessionCookieFromAuthConfig(): Promise<string> {
  const authConfig = (await import("@/lib/auth.config")).default;
  return authConfig.cookies.sessionToken.name;
}

async function proxyDashboard(cookie: string): Promise<Response | undefined> {
  const { proxy } = await import("@/proxy");
  return proxy(
    new NextRequest("https://example.test/dashboard", { headers: { cookie } })
  );
}

describe("session cookie seam: auth.config → proxy", () => {
  it.each([
    ["AUTH_URL on https", { AUTH_URL: "https://audit.example" }],
    ["AUTH_URL on http", { AUTH_URL: "http://localhost:3135" }],
    ["NEXT_PUBLIC_APP_URL on https", { NEXT_PUBLIC_APP_URL: "https://audit.example" }],
    ["no URL configured", {}],
  ])("lets the dashboard through with the cookie Auth.js writes (%s)", async (_label, env) => {
    Object.assign(process.env, env);
    const name = await sessionCookieFromAuthConfig();

    const response = await proxyDashboard(`${name}=jwt`);

    expect(response?.headers.get("location")).toBeFalsy();
  });

  it("still sends a request with Auth.js's default cookie name to login", async () => {
    process.env.AUTH_URL = "https://audit.example";
    const name = await sessionCookieFromAuthConfig();
    expect(name).not.toBe("__Secure-authjs.session-token");

    const response = await proxyDashboard("__Secure-authjs.session-token=jwt");

    expect(response?.status).toBe(307);
    expect(new URL(response!.headers.get("location")!).pathname).toBe("/auth/login");
  });
});

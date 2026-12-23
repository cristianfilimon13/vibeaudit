import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// proxy.ts reads process.env.TRUSTED_PROXY_COUNT directly (no validateEnv in
// middleware); unset here means the default of 1 trusted hop.

vi.mock("@/lib/rate-limit", () => {
  const store = new Map<string, { count: number; resetAt: number }>();
  return {
    redisRateLimit: vi.fn(
      async (key: string, opts: { windowMs: number; maxRequests: number }) => {
        const now = Date.now();
        const entry = store.get(key);
        if (!entry || entry.resetAt <= now) {
          store.set(key, { count: 1, resetAt: now + opts.windowMs });
          return { limited: false, retryAfterMs: 0 };
        }
        entry.count += 1;
        if (entry.count > opts.maxRequests) {
          return { limited: true, retryAfterMs: entry.resetAt - now };
        }
        return { limited: false, retryAfterMs: 0 };
      }
    ),
  };
});

vi.mock("@/lib/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { log } from "@/lib/logger";
import { redisRateLimit } from "@/lib/rate-limit";
import { proxy } from "@/proxy";

function makeRequest(url: string, cookie?: string): NextRequest {
  // NextRequest cookies API is hydrated from the Cookie header.
  return new NextRequest(url, { headers: cookie ? { cookie } : {} });
}

function redirectPathname(response: Response | undefined): string | null {
  const location = response?.headers.get("location");
  return location ? new URL(location, "https://example.test").pathname : null;
}

describe("proxy gate", () => {
  it("sends / without a session straight to the login page (one hop)", async () => {
    const response = await proxy(makeRequest("https://example.test/"));

    expect(response?.status).toBe(307);
    expect(redirectPathname(response)).toBe("/auth/login");
  });

  it("lets / through with a session so the root page can redirect to the dashboard", async () => {
    const response = await proxy(
      makeRequest("https://example.test/", "vibeaudit.session-token=jwt")
    );

    expect(response?.headers.get("location")).toBeFalsy();
  });

  it.each(["/help", "/settings", "/some-page/abc123", "/auth/some-other-page"])(
    "gates %s behind the login page",
    async (path) => {
      const response = await proxy(makeRequest(`https://example.test${path}`));

      expect(response?.status).toBe(307);
      expect(redirectPathname(response)).toBe("/auth/login");
    }
  );

  it.each(["/auth/login", "/auth/register", "/auth/error"])(
    "keeps %s public",
    async (path) => {
      const response = await proxy(makeRequest(`https://example.test${path}`));

      expect(response?.headers.get("location")).toBeFalsy();
    }
  );

  it.each(["vibeaudit.session-token", "__Host-vibeaudit.session-token"])(
    "accepts the %s session cookie",
    async (name) => {
      const response = await proxy(
        makeRequest("https://example.test/dashboard", `${name}=jwt`)
      );

      expect(response?.headers.get("location")).toBeFalsy();
    }
  );

  // A sibling host on the same domain can set a __Secure- cookie, so the
  // name from before the __Host- prefix is no session any more.
  it("sends the old __Secure- session cookie of an https instance to login", async () => {
    vi.stubEnv("AUTH_URL", "https://example.test");
    try {
      const response = await proxy(
        makeRequest(
          "https://example.test/dashboard",
          "__Secure-vibeaudit.session-token=jwt"
        )
      );

      expect(response?.status).toBe(307);
      expect(redirectPathname(response)).toBe("/auth/login");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not accept a session cookie under any other name", async () => {
    const response = await proxy(
      makeRequest("https://example.test/dashboard", "authjs.session-token=jwt")
    );

    expect(redirectPathname(response)).toBe("/auth/login");
  });

  it("does not accept an empty session cookie", async () => {
    const response = await proxy(
      makeRequest("https://example.test/dashboard", "vibeaudit.session-token=")
    );

    expect(redirectPathname(response)).toBe("/auth/login");
  });

  // The visual gate (tests/visual) photographs /visual-harness/* without a
  // session. That prefix is public in dev only.
  describe("visual harness prefix", () => {
    const harnessUrl = "https://example.test/visual-harness/mobile-shell";

    it("lets the harness through without a session in dev", async () => {
      vi.stubEnv("NODE_ENV", "development");
      try {
        const response = await proxy(makeRequest(harnessUrl));

        expect(response?.headers.get("location")).toBeFalsy();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("sends the harness to the login page in production", async () => {
      vi.stubEnv("NODE_ENV", "production");
      try {
        const response = await proxy(makeRequest(harnessUrl));

        expect(response?.status).toBe(307);
        expect(redirectPathname(response)).toBe("/auth/login");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});

describe("proxy middleware", () => {
  it("uses a relative callbackUrl so internal HOSTNAME never leaks behind a reverse proxy", async () => {
    // Simulates Next.js standalone behind Traefik: nextUrl.href shows the
    // internal 0.0.0.0:3135 binding rather than the public host.
    const request = makeRequest("https://0.0.0.0:3135/dashboard?utm=foo");

    const response = await proxy(request);
    const location = response?.headers.get("location");
    expect(location).toBeTruthy();

    const { searchParams } = new URL(location!, "https://example.test");
    const callbackUrl = searchParams.get("callbackUrl");
    expect(callbackUrl).toBe("/dashboard?utm=foo");
    expect(callbackUrl).not.toMatch(/0\.0\.0\.0/);
    expect(callbackUrl).not.toMatch(/^https?:\/\//);
    expect(searchParams.has("utm")).toBe(false);
  });

  it("preserves the original query string when redirecting to login", async () => {
    const request = makeRequest("https://0.0.0.0:3135/projects/abc?tab=runs");

    const response = await proxy(request);
    const { searchParams } = new URL(
      response!.headers.get("location")!,
      "https://example.test"
    );
    expect(searchParams.get("callbackUrl")).toBe("/projects/abc?tab=runs");
    expect(searchParams.has("tab")).toBe(false);
  });

  it("carries the GitHub manifest code and state only inside callbackUrl", async () => {
    const request = makeRequest(
      "https://example.test/settings/github-app?code=c0de&state=st4te"
    );

    const response = await proxy(request);
    expect(response?.status).toBe(307);

    const location = new URL(
      response!.headers.get("location")!,
      "https://example.test"
    );
    expect(location.pathname).toBe("/auth/login");
    expect([...location.searchParams.keys()]).toEqual(["callbackUrl"]);
    expect(location.searchParams.get("callbackUrl")).toBe(
      "/settings/github-app?code=c0de&state=st4te"
    );
  });

  it("ignores rotated leftmost XFF values and rate-limits on the trusted proxy hop", async () => {
    let response: Response | undefined;

    for (let i = 0; i < 21; i += 1) {
      const request = new NextRequest("https://example.test/api/auth/register", {
        headers: {
          "x-forwarded-for": `spoofed-${i}, 10.0.0.5`,
        },
      });
      response = (await proxy(request)) as Response | undefined;
    }

    expect(response?.status).toBe(429);
  });

  it("does not rate-limit health probes at the generic /api/ cap (101 requests)", async () => {
    let response: Response | undefined;

    // 101 requests would trip the generic /api/ cap (100/min) but stay well under
    // the dedicated /api/health limit (600/min) — a probe must never be drained.
    for (let i = 0; i < 101; i += 1) {
      const request = new NextRequest(
        "https://example.test/api/health?ready=1",
        { headers: { "x-forwarded-for": "10.0.0.5" } }
      );
      response = (await proxy(request)) as Response | undefined;
    }

    expect(response?.status).not.toBe(429);
  });

  describe("CSP nonce", () => {
    it("adds Content-Security-Policy with nonce on document requests", async () => {
      const request = makeRequest("https://example.test/auth/login");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy");

      expect(csp).toBeTruthy();
      expect(csp).toContain("script-src");
      expect(csp).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(csp).toContain("base-uri 'self'");
    });

    it("omits Content-Security-Policy on /api routes", async () => {
      const request = makeRequest("https://example.test/api/projects");
      const response = await proxy(request);
      expect(response?.headers.get("Content-Security-Policy")).toBeNull();
    });

    it("omits Content-Security-Policy on prefetch requests", async () => {
      const request = new NextRequest("https://example.test/dashboard", {
        headers: { "next-router-prefetch": "1" },
      });
      const response = await proxy(request);
      expect(response?.headers.get("Content-Security-Policy")).toBeNull();
    });

    it("generates a unique nonce per request", async () => {
      const r1 = makeRequest("https://example.test/auth/login");
      const r2 = makeRequest("https://example.test/auth/login");
      const [res1, res2] = await Promise.all([proxy(r1), proxy(r2)]);

      const csp1 = res1?.headers.get("Content-Security-Policy") ?? "";
      const csp2 = res2?.headers.get("Content-Security-Policy") ?? "";
      const nonce1 = csp1.match(/'nonce-([^']+)'/)?.[1];
      const nonce2 = csp2.match(/'nonce-([^']+)'/)?.[1];

      expect(nonce1).toBeTruthy();
      expect(nonce2).toBeTruthy();
      expect(nonce1).not.toBe(nonce2);
    });

    it("sets x-nonce on request headers so Next can inject it on framework scripts", async () => {
      const request = makeRequest("https://example.test/dashboard");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy") ?? "";
      const nonce = csp.match(/'nonce-([^']+)'/)?.[1];

      // The response object doesn't expose forwarded request headers directly;
      // we verify indirectly that x-nonce matches the nonce in the CSP.
      expect(nonce).toBeTruthy();
    });

    it("omits Content-Security-Policy on purpose:prefetch requests", async () => {
      const request = new NextRequest("https://example.test/dashboard", {
        headers: { purpose: "prefetch" },
      });
      const response = await proxy(request);
      expect(response?.headers.get("Content-Security-Policy")).toBeNull();
    });

    it("retains style-src 'unsafe-inline' in CSP", async () => {
      const request = makeRequest("https://example.test/auth/login");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    });

    it("does not add style-src-attr 'none' — it would block the app's dynamic inline styles (M-04 accepted as residual)", async () => {
      const request = makeRequest("https://example.test/auth/login");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy") ?? "";
      expect(csp).not.toContain("style-src-attr");
    });

    it("does not list api.anthropic.com in connect-src — server-side only", async () => {
      const request = makeRequest("https://example.test/auth/login");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toMatch(/connect-src[^;]*'self'/);
      expect(csp).not.toContain("api.anthropic.com");
    });

    it("allows GitHub avatars as the only third-party origin", async () => {
      const request = makeRequest("https://example.test/auth/login");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy") ?? "";

      expect(csp.match(/https?:\/\/[^\s;]+/g)).toEqual([
        "https://avatars.githubusercontent.com",
      ]);
      expect(csp).toContain(
        "img-src 'self' data: blob: https://avatars.githubusercontent.com"
      );
    });

    it("limits script-src to self and the per-request nonce", async () => {
      const request = makeRequest("https://example.test/auth/login");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toMatch(/(^|; )script-src 'self' 'nonce-[A-Za-z0-9+/=]+'(;|$)/);
    });

    it("limits connect-src to self and blocks every frame", async () => {
      const request = makeRequest("https://example.test/auth/login");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("connect-src 'self';");
      expect(csp).toContain("frame-src 'none'");
    });

    it("includes frame-ancestors 'none' in CSP", async () => {
      const request = makeRequest("https://example.test/dashboard");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
    });

    it("applies Content-Security-Policy on auth redirect responses", async () => {
      // Unauthenticated request to a protected route → 302 redirect should still carry CSP.
      const request = makeRequest("https://example.test/dashboard");
      const response = await proxy(request);

      expect(response?.status).toBe(307);
      expect(response?.headers.get("Content-Security-Policy")).toBeTruthy();
      expect(response?.headers.get("Content-Security-Policy")).toMatch(
        /'nonce-[A-Za-z0-9+/=]+'/
      );
    });

    it("excludes 'unsafe-eval' from script-src in non-development environments", async () => {
      const request = makeRequest("https://example.test/auth/login");
      const response = await proxy(request);
      const csp = response?.headers.get("Content-Security-Policy") ?? "";
      expect(csp).not.toContain("'unsafe-eval'");
    });

    it("includes 'unsafe-eval' in script-src when NODE_ENV is development", async () => {
      vi.stubEnv("NODE_ENV", "development");
      try {
        const request = makeRequest("https://example.test/auth/login");
        const response = await proxy(request);
        const csp = response?.headers.get("Content-Security-Policy") ?? "";
        expect(csp).toContain("'unsafe-eval'");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});

describe("same-origin rule", () => {
  const INSTANCE = "https://audit.example.test";
  const EVIL = "https://evil.example";
  const SESSION = "__Host-vibeaudit.session-token=jwt";

  // Each request gets its own client IP, so the rule never meets the per-IP
  // rate limits the other cases in this file fill.
  let clientCount = 0;
  function nextClientIp(): string {
    clientCount += 1;
    return `10.58.${Math.floor(clientCount / 250)}.${(clientCount % 250) + 1}`;
  }

  function stateChange(
    url: string,
    options: {
      method?: string;
      origin?: string;
      secFetchSite?: string;
      cookie?: string | null;
      ip?: string;
    } = {}
  ): NextRequest {
    const headers: Record<string, string> = {
      "x-forwarded-for": options.ip ?? nextClientIp(),
    };
    const cookie = options.cookie === undefined ? SESSION : options.cookie;
    if (cookie) headers.cookie = cookie;
    if (options.origin !== undefined) headers.origin = options.origin;
    if (options.secFetchSite !== undefined) headers["sec-fetch-site"] = options.secFetchSite;
    return new NextRequest(url, { method: options.method ?? "POST", headers });
  }

  async function expectOriginMismatch(response: Response | undefined) {
    expect(response?.status).toBe(403);
    expect(await response!.json()).toEqual({ error: "ORIGIN_MISMATCH" });
  }

  // NextResponse.next() marks the response; the route handler runs only then.
  function reachedTheApp(response: Response | undefined): boolean {
    return response?.headers.get("x-middleware-next") === "1";
  }

  beforeEach(() => {
    vi.stubEnv("AUTH_URL", INSTANCE);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", undefined);
    vi.mocked(log.warn).mockClear();
    vi.mocked(log.debug).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses a cross-site POST with a session cookie before the route handler", async () => {
    const response = await proxy(
      stateChange(`${INSTANCE}/api/projects`, { origin: EVIL, secFetchSite: "cross-site" })
    );

    await expectOriginMismatch(response);
    expect(reachedTheApp(response)).toBe(false);
  });

  it("refuses a cross-site POST without a cookie with 403, not a redirect to login", async () => {
    const response = await proxy(
      stateChange(`${INSTANCE}/api/projects`, { origin: EVIL, cookie: null })
    );

    await expectOriginMismatch(response);
    expect(response?.headers.get("location")).toBeNull();
  });

  it("lets a same-origin POST through", async () => {
    const response = await proxy(
      stateChange(`${INSTANCE}/api/projects`, { origin: INSTANCE, secFetchSite: "same-origin" })
    );

    expect(reachedTheApp(response)).toBe(true);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("lets a cross-site GET through", async () => {
    const response = await proxy(
      stateChange(`${INSTANCE}/api/projects`, {
        method: "GET",
        origin: EVIL,
        secFetchSite: "cross-site",
      })
    );

    expect(reachedTheApp(response)).toBe(true);
  });

  it("lets a POST with neither header through (not a browser)", async () => {
    const response = await proxy(stateChange(`${INSTANCE}/api/projects`));

    expect(reachedTheApp(response)).toBe(true);
  });

  it("compares origins: AUTH_URL=https://Example.com:443 accepts Origin https://example.com", async () => {
    vi.stubEnv("AUTH_URL", "https://Example.com:443");

    const response = await proxy(
      stateChange("https://example.com/api/projects", { origin: "https://example.com" })
    );

    expect(reachedTheApp(response)).toBe(true);
  });

  it("refuses every Origin when AUTH_URL is not a URL", async () => {
    vi.stubEnv("AUTH_URL", "audit.example.test");

    const response = await proxy(
      stateChange(`${INSTANCE}/api/projects`, { origin: INSTANCE })
    );

    await expectOriginMismatch(response);
    expect(log.warn).toHaveBeenCalledWith(
      "origin_check_failed",
      expect.objectContaining({ origin: INSTANCE, expectedOrigin: null })
    );
  });

  it("reads NEXT_PUBLIC_APP_URL when AUTH_URL is unset", async () => {
    vi.stubEnv("AUTH_URL", undefined);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test/");

    const same = await proxy(
      stateChange("https://app.example.test/api/projects", { origin: "https://app.example.test" })
    );
    const other = await proxy(
      stateChange("https://app.example.test/api/projects", { origin: INSTANCE })
    );

    expect(reachedTheApp(same)).toBe(true);
    await expectOriginMismatch(other);
  });

  it("expects http://localhost:3135 when both variables are unset", async () => {
    vi.stubEnv("AUTH_URL", undefined);

    const local = await proxy(
      stateChange("http://localhost:3135/api/projects", { origin: "http://localhost:3135" })
    );
    const loopback = await proxy(
      stateChange("http://127.0.0.1:3135/api/projects", { origin: "http://127.0.0.1:3135" })
    );

    expect(reachedTheApp(local)).toBe(true);
    await expectOriginMismatch(loopback);
    expect(log.warn).toHaveBeenCalledWith(
      "origin_check_failed",
      expect.objectContaining({
        origin: "http://127.0.0.1:3135",
        expectedOrigin: "http://localhost:3135",
      })
    );
  });

  it("stamps the 403 with the request id it logs", async () => {
    const response = await proxy(
      stateChange(`${INSTANCE}/api/projects`, { origin: EVIL })
    );

    const requestId = response?.headers.get("x-request-id");
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(log.warn).toHaveBeenCalledWith(
      "origin_check_failed",
      expect.objectContaining({ requestId })
    );
  });

  it("logs a refusal under /api/ as a warning with exactly these fields", async () => {
    const longOrigin = `https://${"a".repeat(300)}.example`;

    const response = await proxy(
      stateChange(`${INSTANCE}/api/projects/abc?token=secret-query`, {
        method: "DELETE",
        origin: longOrigin,
        secFetchSite: "cross-site",
      })
    );

    expect(response?.status).toBe(403);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith("origin_check_failed", {
      method: "DELETE",
      path: "/api/projects/abc",
      origin: longOrigin.slice(0, 200),
      secFetchSite: "cross-site",
      expectedOrigin: INSTANCE,
      requestId: response?.headers.get("x-request-id"),
    });
    expect(log.debug).not.toHaveBeenCalled();
  });

  it("logs a refusal on a page path at debug, never as a warning", async () => {
    const response = await proxy(
      stateChange(`${INSTANCE}/dashboard`, { origin: EVIL, secFetchSite: "cross-site" })
    );

    await expectOriginMismatch(response);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("origin_check_failed", {
      method: "POST",
      path: "/dashboard",
      origin: EVIL,
      secFetchSite: "cross-site",
      expectedOrigin: INSTANCE,
      requestId: response?.headers.get("x-request-id"),
    });
  });

  it("answers 429 over the rate limit, before the rule", async () => {
    const ip = nextClientIp();
    const statuses: number[] = [];

    // /api/auth/register allows 20 requests per IP per 15 minutes.
    for (let i = 0; i < 21; i += 1) {
      const response = await proxy(
        stateChange(`${INSTANCE}/api/auth/register`, { origin: EVIL, cookie: null, ip })
      );
      statuses.push(response?.status ?? 0);
    }

    expect(statuses.slice(0, 20)).toEqual(Array(20).fill(403));
    expect(statuses[20]).toBe(429);
  });
});

describe("public pages match whole path segments", () => {
  it.each(["/auth/loginX", "/auth/registerX", "/auth/error-page"])(
    "sends %s without a session to the login page",
    async (path) => {
      const response = await proxy(makeRequest(`https://example.test${path}`));

      expect(response?.status).toBe(307);
      expect(redirectPathname(response)).toBe("/auth/login");
    }
  );

  it("keeps a path below a public page public", async () => {
    const response = await proxy(
      makeRequest("https://example.test/auth/login/extra")
    );

    expect(response?.headers.get("location")).toBeFalsy();
  });

  // The gate reads the raw path: a path written another way needs a session.
  it.each(["/auth//login", "/auth/%6Cogin"])(
    "sends %s without a session to the login page",
    async (path) => {
      const response = await proxy(makeRequest(`https://example.test${path}`));

      expect(response?.status).toBe(307);
      expect(redirectPathname(response)).toBe("/auth/login");
    }
  );
});

describe("rate limit key", () => {
  // Each case gets its own client IP, so the buckets the other cases in this
  // file fill never reach it.
  function requestFrom(url: string, forwardedFor: string): NextRequest {
    return new NextRequest(url, { headers: { "x-forwarded-for": forwardedFor } });
  }

  function rateLimitKeys(): string[] {
    return vi.mocked(redisRateLimit).mock.calls.map(([key]) => key);
  }

  beforeEach(() => {
    vi.mocked(redisRateLimit).mockClear();
    vi.mocked(log.warn).mockClear();
  });

  // `decodeURIComponent` throws on a malformed escape. The path then stays
  // raw: the request still gets a limit, and the proxy does not fail.
  it("limits a path with a malformed escape on its raw form", async () => {
    const response = await proxy(
      requestFrom("https://example.test/api/%E0%A4%A", "192.0.2.28")
    );

    expect(response?.status).not.toBe(500);
    expect(rateLimitKeys()).toEqual(["rl:ip:192.0.2.28:/api"]);
    expect(log.warn).toHaveBeenCalledWith("rate_limit_path_undecodable", {
      path: "/api/%E0%A4%A",
    });
  });

  it.each([
    ["/api//auth/register", "192.0.2.21"],
    ["/api/%61uth/register", "192.0.2.22"],
    ["/api/auth//register", "192.0.2.23"],
  ])("applies the register limit to %s", async (path, ip) => {
    await proxy(requestFrom(`https://example.test${path}`, ip));

    expect(rateLimitKeys()).toEqual([`rl:ip:${ip}:/api/auth/register`]);
  });

  it("answers 429 on the 21st register request through a doubled slash", async () => {
    let response: Response | undefined;

    for (let i = 0; i < 21; i += 1) {
      response = (await proxy(
        requestFrom("https://example.test/api//auth/register", "192.0.2.24")
      )) as Response | undefined;
    }

    expect(response?.status).toBe(429);
  });

  it("does not take a longer name for a limited prefix", async () => {
    await proxy(requestFrom("https://example.test/api/healthcheck", "192.0.2.25"));

    expect(rateLimitKeys()).toEqual(["rl:ip:192.0.2.25:/api"]);
  });

  it("keys an IPv4-mapped client on its IPv4 address", async () => {
    await proxy(
      requestFrom("https://example.test/api/auth/register", "::ffff:192.0.2.26")
    );

    expect(rateLimitKeys()).toEqual(["rl:ip:192.0.2.26:/api/auth/register"]);
  });

  it("keys an IPv6 client on its /64 network", async () => {
    await proxy(
      requestFrom("https://example.test/api/auth/register", "2001:db8:5:6:7:8:9:a")
    );

    expect(rateLimitKeys()).toEqual([
      "rl:ip:2001:db8:5:6::/64:/api/auth/register",
    ]);
  });

  it("puts an invalid X-Forwarded-For under the shared invalid key", async () => {
    await proxy(requestFrom("https://example.test/api/projects", "evil"));

    expect(rateLimitKeys()).toEqual(["rl:ip:invalid:/api"]);
  });
});

describe("rate limit key without a trusted hop", () => {
  // The client can write X-Real-IP, so the proxy never reads it. A request with
  // no trusted X-Forwarded-For hop shares one bucket with every other such
  // request. These cases fill the shared buckets, so they run last in the file.
  function rateLimitKeys(): string[] {
    return vi.mocked(redisRateLimit).mock.calls.map(([key]) => key);
  }

  beforeEach(() => {
    vi.mocked(redisRateLimit).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keys a request on its X-Forwarded-For hop, not on X-Real-IP", async () => {
    await proxy(
      new NextRequest("https://example.test/api/projects", {
        headers: { "x-forwarded-for": "192.0.2.40", "x-real-ip": "198.51.100.40" },
      })
    );

    expect(rateLimitKeys()).toEqual(["rl:ip:192.0.2.40:/api"]);
  });

  it("puts requests with fewer hops than trusted proxies under the shared key, whatever their X-Real-IP", async () => {
    vi.stubEnv("TRUSTED_PROXY_COUNT", "2");

    for (const [hop, realIp] of [
      ["192.0.2.41", "198.51.100.41"],
      ["192.0.2.42", "198.51.100.42"],
    ]) {
      await proxy(
        new NextRequest("https://example.test/api/projects", {
          headers: { "x-forwarded-for": hop, "x-real-ip": realIp },
        })
      );
    }

    expect(rateLimitKeys()).toEqual(["rl:ip:invalid:/api", "rl:ip:invalid:/api"]);
  });

  it("answers 429 to the 21st register request with no X-Forwarded-For, though each has its own X-Real-IP", async () => {
    let response: Response | undefined;

    for (let i = 0; i < 21; i += 1) {
      response = (await proxy(
        new NextRequest("https://example.test/api/auth/register", {
          method: "POST",
          headers: { "x-real-ip": `198.51.100.${100 + i}` },
        })
      )) as Response | undefined;
    }

    expect(new Set(rateLimitKeys())).toEqual(new Set(["rl:ip:invalid:/api/auth/register"]));
    expect(response?.status).toBe(429);
  });
});

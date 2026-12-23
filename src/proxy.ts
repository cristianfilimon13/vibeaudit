import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  getClientIp,
  parseTrustedProxyCount,
  rateLimitIpKey,
} from "@/lib/net/client-ip";
import { checkSameOrigin } from "@/lib/net/same-origin";
import { redisRateLimit } from "@/lib/rate-limit";
import { isPublicApiPath, matchesPathPrefix } from "@/lib/public-surfaces";
import { sessionCookieNames } from "@/lib/auth/cookie-names";
import { runtimeInstanceOrigin } from "@/lib/instance-origin";
import { log } from "@/lib/logger";

// Every other page, `/` included, needs a session.
const publicRoutes = ["/auth/login", "/auth/register", "/auth/error"];
// Public outside production only: the visual gate (tests/visual) photographs
// these pages without a session. Each page also calls notFound() in production.
const devOnlyPublicRoutes = ["/visual-harness"];
const CSP_HEADER = "Content-Security-Policy";

// The session cookie in both forms: plain (http instance) and `__Host-`
// (https instance). Accepting either keeps the session gate independent of
// the instance URL that auth.config.ts names the cookie from. An old
// `__Secure-` cookie is no session: another host on the domain can set one.
const SESSION_COOKIE_NAMES = [
  sessionCookieNames("http://").sessionToken,
  sessionCookieNames("https://").sessionToken,
];

// The raw path, segment by segment: `/auth/loginX` and a path written another
// way (`/auth//login`) need a session.
function isPublicRoute(pathname: string): boolean {
  if (matchesPathPrefix(pathname, publicRoutes)) return true;
  if (
    process.env.NODE_ENV !== "production" &&
    devOnlyPublicRoutes.some((route) => pathname.startsWith(`${route}/`))
  ) {
    return true;
  }
  if (isPublicApiPath(pathname)) return true;
  return false;
}

// Each pattern is a path prefix matched segment by segment (matchesPathPrefix):
// `/api/health` covers `/api/health/x`, not `/api/healthcheck`. The first match
// wins, so a narrower prefix comes before a wider one.
const RATE_LIMITS: {
  pattern: string;
  windowMs: number;
  maxRequests: number;
}[] = [
  {
    pattern: "/api/auth/register",
    windowMs: 15 * 60 * 1000,
    maxRequests: 20,
  },
  { pattern: "/api/auth", windowMs: 15 * 60 * 1000, maxRequests: 200 },
  // Health probes (container HEALTHCHECK + LB readiness) hit this from a single
  // source IP at a steady cadence — a generous limit keeps legitimate probes
  // from tripping the generic /api cap (which would make the LB drain a healthy
  // instance) while still bounding abuse. Must precede the /api catch-all.
  { pattern: "/api/health", windowMs: 60 * 1000, maxRequests: 600 },
  { pattern: "/api", windowMs: 60 * 1000, maxRequests: 100 },
];

// A header value or a path in the log line is cut to this length.
const LOGGED_HEADER_MAX_LENGTH = 200;

// The path the rate limits match on: decoded once, every run of slashes made
// one, so `/api//auth/register` and `/api/%61uth/register` take the register
// limit. Only the rate limits read this path; the session gate reads the raw
// one.
function normalizePathForRateLimit(pathname: string): string {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // A malformed escape (`/api/%E0%A4%A`) keeps the raw path, so the request
    // still gets a limit; the slashes still collapse below.
    log.warn("rate_limit_path_undecodable", {
      path: pathname.slice(0, LOGGED_HEADER_MAX_LENGTH),
    });
  }
  return decoded.replace(/\/{2,}/g, "/");
}

async function checkRateLimit(
  request: NextRequest
): Promise<NextResponse | null> {
  const pathname = normalizePathForRateLimit(request.nextUrl.pathname);
  // Read process.env directly (not validateEnv()): proxy.ts runs on every
  // request and is widely exercised in tests — coupling it to the full env
  // schema breaks test isolation (see the note in src/lib/env.ts).
  // parseTrustedProxyCount already defaults a missing value to 1.
  const trustedProxyCount = parseTrustedProxyCount(
    process.env.TRUSTED_PROXY_COUNT
  );

  for (const rl of RATE_LIMITS) {
    if (matchesPathPrefix(pathname, [rl.pattern])) {
      const ip = getClientIp(request.headers, trustedProxyCount);
      // The normalized client, not the raw header: every invalid value shares
      // one key, and one IPv6 host gets one key for its /64. A valid address
      // still gets its own key, so a client that can write this hop (no
      // trusted proxy in front, or a wrong TRUSTED_PROXY_COUNT) can rotate
      // through addresses.
      const key = `rl:ip:${rateLimitIpKey(ip)}:${rl.pattern}`;
      const result = await redisRateLimit(key, {
        windowMs: rl.windowMs,
        maxRequests: rl.maxRequests,
      });

      if (result.limited) {
        return NextResponse.json(
          { error: "Too many requests", retryAfterMs: result.retryAfterMs },
          {
            status: 429,
            headers: {
              "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)),
            },
          }
        );
      }
      break;
    }
  }

  return null;
}

// The same-origin rule (src/lib/net/same-origin.ts). It runs before the
// session gate: a cross-site POST gets 403 whether or not it carries a cookie.
// The 403 body names no origin; the expected one is only in the log line.
function checkRequestOrigin(
  request: NextRequest,
  requestId: string
): NextResponse | null {
  const { pathname } = request.nextUrl;
  const origin = request.headers.get("origin");
  const secFetchSite = request.headers.get("sec-fetch-site");
  // The run-time env, not validateEnv(): validating the whole env on every
  // request is too much for the proxy. It is the URL auth.config.ts names the
  // cookies from and getInstanceUrl() builds the GitHub App URLs from.
  const expectedOrigin = runtimeInstanceOrigin();

  const verdict = checkSameOrigin({
    method: request.method,
    pathname,
    origin,
    secFetchSite,
    instanceOrigin: expectedOrigin,
  });
  if (verdict.ok) return null;

  // No cookie and no query string: the line tells the owner which address the
  // browser used, nothing more.
  const fields = {
    method: request.method,
    path: pathname,
    origin: origin?.slice(0, LOGGED_HEADER_MAX_LENGTH) ?? null,
    secFetchSite: secFetchSite?.slice(0, LOGGED_HEADER_MAX_LENGTH) ?? null,
    expectedOrigin,
    requestId,
  };
  // A refused API call can mean a wrong AUTH_URL, so the owner must see it. A
  // refused page POST (a stray form, a Server Action from another site) is
  // noise next to it.
  if (pathname.startsWith("/api/")) {
    log.warn("origin_check_failed", fields);
  } else {
    log.debug("origin_check_failed", fields);
  }
  return NextResponse.json({ error: "ORIGIN_MISMATCH" }, { status: 403 });
}

function isPrefetchRequest(request: NextRequest): boolean {
  return (
    request.headers.has("next-router-prefetch") ||
    request.headers.get("purpose")?.toLowerCase() === "prefetch"
  );
}

function shouldApplyCsp(request: NextRequest): boolean {
  return (
    !request.nextUrl.pathname.startsWith("/api") && !isPrefetchRequest(request)
  );
}

function buildContentSecurityPolicy(nonce: string): string {
  const scriptSrc = [
    "'self'",
    `'nonce-${nonce}'`,
    ...(process.env.NODE_ENV === "development" ? ["'unsafe-eval'"] : []),
  ].join(" ");

  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    // Tailwind/shadcn need 'unsafe-inline' for <style> blocks. We deliberately
    // do NOT add `style-src-attr 'none'`: the app renders
    // dynamic inline style="…" attributes (grid-template-columns on the project
    // /run tables, progress-bar widths, charts, sonner toasts) that 'none' would
    // block under the enforcing CSP, breaking layout. The residual style-attr
    // injection risk is accepted (matches the other LOW/INFO residuals).
    "style-src 'self' 'unsafe-inline'",
    // GitHub avatars are the only third-party origin the browser loads.
    "img-src 'self' data: blob: https://avatars.githubusercontent.com",
    "font-src 'self'",
    // All Anthropic API calls are server-side; the browser never connects there.
    "connect-src 'self'",
    // The app embeds no frames.
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
  ].join("; ");
}

function setCspHeader(response: NextResponse, csp: string | null): NextResponse {
  if (csp) {
    response.headers.set(CSP_HEADER, csp);
  }
  return response;
}

// Read the session cookie directly: this is an optimistic gate only.
// API routes still validate the JWT session with getAuthSession().
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Correlation id: generated fresh per request (we do not trust an inbound
  // x-request-id, which a client could spoof). Echoed on EVERY response — 429s,
  // redirects, and handled requests alike — so any response can be traced, and
  // forwarded to the route handler as a request header so its logs and any
  // BullMQ job it enqueues carry the same id into the worker.
  const requestId = crypto.randomUUID();
  const stamp = (res: NextResponse): NextResponse => {
    res.headers.set("x-request-id", requestId);
    return res;
  };

  const rateLimitResponse = await checkRateLimit(request);
  if (rateLimitResponse) return stamp(rateLimitResponse);

  const originRefusal = checkRequestOrigin(request, requestId);
  if (originRefusal) return stamp(originRefusal);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-request-id", requestId);
  const nonce = shouldApplyCsp(request)
    ? Buffer.from(crypto.randomUUID()).toString("base64")
    : null;
  const csp = nonce ? buildContentSecurityPolicy(nonce) : null;

  if (nonce && csp) {
    requestHeaders.set("x-nonce", nonce);
    requestHeaders.set(CSP_HEADER, csp);
  }

  const isLoggedIn = SESSION_COOKIE_NAMES.some(
    (name) => !!request.cookies.get(name)?.value
  );

  if (!isPublicRoute(pathname)) {
    if (!isLoggedIn) {
      const signInUrl = request.nextUrl.clone();
      signInUrl.pathname = "/auth/login";
      // The request query travels only inside callbackUrl, never beside it.
      signInUrl.search = "";
      // Use a relative path so the public host isn't baked in: behind a
      // reverse proxy, request.nextUrl.href reflects the internal
      // HOSTNAME:PORT binding and would otherwise leak into callbackUrl.
      signInUrl.searchParams.set(
        "callbackUrl",
        `${request.nextUrl.pathname}${request.nextUrl.search}`
      );
      return stamp(setCspHeader(NextResponse.redirect(signInUrl), csp));
    }

    if (pathname.startsWith("/auth/")) {
      return stamp(
        setCspHeader(
          NextResponse.redirect(new URL("/dashboard", request.nextUrl)),
          csp
        )
      );
    }
  }

  const response = NextResponse.next({
    request: { headers: requestHeaders },
  });
  return stamp(setCspHeader(response, csp));
}

export const config = {
  // The app icons (src/app/favicon.ico, icon.svg, apple-icon.png) stay public:
  // the login page shows them before anyone has a session.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg|apple-icon.png|public/).*)"],
};

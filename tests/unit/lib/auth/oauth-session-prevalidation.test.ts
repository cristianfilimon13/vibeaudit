// @vitest-environment node
import { NextRequest } from "next/server";
import { encode, type JWT } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The check of the session cookie an Auth.js callback carries, before NextAuth
// runs, and the route wrapper that acts on it. NextAuth is replaced by a
// handler that records the request it gets; tests/db/auth/oauth-revoked-session.test.ts
// runs the real callback against Postgres.

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(),
  handler: vi.fn(),
  logAuth: vi.fn(),
  logError: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: mocks.findUser } },
}));

// The http name from sessionCookieNames().
vi.mock("@/lib/auth.config", () => ({
  default: { cookies: { sessionToken: { name: "vibeaudit.session-token" } } },
}));

vi.mock("@/lib/auth", () => ({
  handlers: { GET: mocks.handler, POST: mocks.handler },
}));

vi.mock("@/lib/logger", () => ({
  log: {
    auth: mocks.logAuth,
    info: vi.fn(),
    warn: vi.fn(),
    error: mocks.logError,
    debug: vi.fn(),
  },
}));

import { GET, POST } from "@/app/api/auth/[...nextauth]/route";
import {
  getLinkingSession,
  markOAuthRefusal,
} from "@/lib/auth/oauth-bootstrap-context";
import {
  isAuthCallbackPath,
  prevalidateSessionCookie,
  sessionCookieDeletions,
  withoutSessionCookies,
} from "@/lib/auth/oauth-session-prevalidation";

const ORIGIN = "http://localhost:3135";
const SESSION = "vibeaudit.session-token";
const SECRET = "oauth-session-prevalidation-unit-test-secret";
// The cookies of a GitHub callback besides the session: CSRF, callback URL,
// OAuth state and PKCE verifier.
const FLOW_COOKIES =
  "vibeaudit.csrf-token=csrf-value; vibeaudit.callback-url=http%3A%2F%2Flocalhost%3A3135%2Fdashboard; vibeaudit.state=state-value; vibeaudit.pkce.code_verifier=pkce-value";

function sessionToken(claims: JWT, secret = SECRET, salt = SESSION): Promise<string> {
  return encode({ token: claims, secret, salt });
}

function signedInClaims(overrides: Partial<JWT> = {}): JWT {
  return { sub: "user-1", id: "user-1", sessionVersion: 2, ...overrides };
}

// A token split the way Auth.js chunks a large cookie: name.0, name.1, ...
function chunks(token: string, size: number): string[] {
  const parts: string[] = [];
  for (let start = 0; start < token.length; start += size) {
    parts.push(token.slice(start, start + size));
  }
  return parts;
}

let savedSecret: string | undefined;

beforeEach(() => {
  savedSecret = process.env.AUTH_SECRET;
  process.env.AUTH_SECRET = SECRET;
  mocks.findUser.mockReset();
  mocks.findUser.mockResolvedValue({ sessionVersion: 2 });
  mocks.handler.mockReset();
  mocks.logAuth.mockReset();
  mocks.logError.mockReset();
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = savedSecret;
});

describe("isAuthCallbackPath", () => {
  it.each([
    ["/api/auth/callback/github", true],
    ["/api/auth/callback/credentials", true],
    ["/api/auth/signin/github", false],
    ["/api/auth/session", false],
    ["/api/auth/csrf", false],
    ["/api/auth/callbackx/github", false],
  ])("%s → %s", (pathname, expected) => {
    expect(isAuthCallbackPath(pathname)).toBe(expected);
  });
});

describe("prevalidateSessionCookie", () => {
  it("finds nothing without a cookie header, without a session cookie, or with an empty one", async () => {
    expect(await prevalidateSessionCookie(null)).toEqual({ kind: "none" });
    expect(await prevalidateSessionCookie(FLOW_COOKIES)).toEqual({ kind: "none" });
    expect(await prevalidateSessionCookie(`${SESSION}=; ${FLOW_COOKIES}`)).toEqual({
      kind: "none",
    });
    expect(mocks.findUser).not.toHaveBeenCalled();
  });

  it("accepts a cookie whose version is the row's, and reads only the version by primary key", async () => {
    const token = await sessionToken(signedInClaims());

    const check = await prevalidateSessionCookie(`${FLOW_COOKIES}; ${SESSION}=${token}`);

    expect(check).toEqual({
      kind: "valid",
      userId: "user-1",
      sessionVersion: 2,
      cookieNames: [SESSION],
    });
    expect(mocks.findUser).toHaveBeenCalledOnce();
    expect(mocks.findUser).toHaveBeenCalledWith({
      where: { id: "user-1" },
      select: { sessionVersion: true },
    });
  });

  it("joins a chunked cookie in chunk order, whatever the header order", async () => {
    const token = await sessionToken(signedInClaims({ name: "x".repeat(600) }));
    const [first, second, third] = chunks(token, Math.ceil(token.length / 3));

    const check = await prevalidateSessionCookie(
      `${SESSION}.2=${third}; ${FLOW_COOKIES}; ${SESSION}.0=${first}; ${SESSION}.1=${second}`
    );

    expect(check).toEqual({
      kind: "valid",
      userId: "user-1",
      sessionVersion: 2,
      cookieNames: [`${SESSION}.2`, `${SESSION}.0`, `${SESSION}.1`],
    });
  });

  it("names every chunk of a revoked chunked cookie", async () => {
    mocks.findUser.mockResolvedValue({ sessionVersion: 3 });
    const token = await sessionToken(signedInClaims({ name: "x".repeat(600) }));
    const [first, second] = chunks(token, Math.ceil(token.length / 2));

    const check = await prevalidateSessionCookie(
      `${SESSION}.0=${first}; ${SESSION}.1=${second}; ${FLOW_COOKIES}`
    );

    expect(check).toEqual({
      kind: "revoked",
      reason: "version_changed",
      cookieNames: [`${SESSION}.0`, `${SESSION}.1`],
    });
  });

  it("reads a stray cookie with the session prefix as part of the token, like Auth.js", async () => {
    const token = await sessionToken(signedInClaims());

    const check = await prevalidateSessionCookie(
      `${SESSION}=${token}; ${SESSION}.extra=appended`
    );

    expect(check).toEqual({
      kind: "revoked",
      reason: "undecodable",
      cookieNames: [SESSION, `${SESSION}.extra`],
    });
    expect(mocks.findUser).not.toHaveBeenCalled();
  });

  it("uses the first value of a repeated name, like Auth.js's cookie parser", async () => {
    const token = await sessionToken(signedInClaims());

    const check = await prevalidateSessionCookie(`${SESSION}=${token}; ${SESSION}=garbage`);

    expect(check).toEqual({
      kind: "valid",
      userId: "user-1",
      sessionVersion: 2,
      cookieNames: [SESSION],
    });
  });

  it.each([
    ["garbage", async () => "not-a-session-token"],
    ["another secret", () => sessionToken(signedInClaims(), "a-different-secret-for-this-test")],
    ["another cookie name as salt", () => sessionToken(signedInClaims(), SECRET, "authjs.session-token")],
  ])("treats an undecodable cookie (%s) as revoked, without a database read", async (_label, makeToken) => {
    const check = await prevalidateSessionCookie(`${SESSION}=${await makeToken()}; ${FLOW_COOKIES}`);

    expect(check).toEqual({ kind: "revoked", reason: "undecodable", cookieNames: [SESSION] });
    expect(mocks.findUser).not.toHaveBeenCalled();
  });

  it("treats a cookie without a numeric session version as revoked, without a database read", async () => {
    const legacy = await sessionToken({ sub: "user-1", id: "user-1" });
    const stringVersion = await sessionToken({
      sub: "user-1",
      sessionVersion: "2" as unknown as number,
    });

    expect(await prevalidateSessionCookie(`${SESSION}=${legacy}`)).toEqual({
      kind: "revoked",
      reason: "no_version",
      cookieNames: [SESSION],
    });
    expect(await prevalidateSessionCookie(`${SESSION}=${stringVersion}`)).toEqual({
      kind: "revoked",
      reason: "no_version",
      cookieNames: [SESSION],
    });
    expect(mocks.findUser).not.toHaveBeenCalled();
  });

  it("treats a cookie that names no user as revoked", async () => {
    const token = await sessionToken({ sessionVersion: 2 });

    expect(await prevalidateSessionCookie(`${SESSION}=${token}`)).toEqual({
      kind: "revoked",
      reason: "user_missing",
      cookieNames: [SESSION],
    });
  });

  it("treats a cookie whose user row is gone as revoked", async () => {
    mocks.findUser.mockResolvedValue(null);
    const token = await sessionToken(signedInClaims());

    expect(await prevalidateSessionCookie(`${SESSION}=${token}`)).toEqual({
      kind: "revoked",
      reason: "user_missing",
      cookieNames: [SESSION],
    });
  });

  it("treats a cookie with another version than the row's as revoked", async () => {
    mocks.findUser.mockResolvedValue({ sessionVersion: 3 });
    const token = await sessionToken(signedInClaims());

    expect(await prevalidateSessionCookie(`${SESSION}=${token}`)).toEqual({
      kind: "revoked",
      reason: "version_changed",
      cookieNames: [SESSION],
    });
  });

  it("lets a database error through", async () => {
    const failure = new Error("connection refused");
    mocks.findUser.mockRejectedValue(failure);
    const token = await sessionToken(signedInClaims());

    await expect(prevalidateSessionCookie(`${SESSION}=${token}`)).rejects.toBe(failure);
  });

  it("refuses to check a cookie without AUTH_SECRET", async () => {
    const token = await sessionToken(signedInClaims());
    delete process.env.AUTH_SECRET;

    await expect(prevalidateSessionCookie(`${SESSION}=${token}`)).rejects.toThrow(
      /AUTH_SECRET is not set/
    );
    expect(mocks.findUser).not.toHaveBeenCalled();
  });
});

describe("withoutSessionCookies", () => {
  it("drops every session cookie and keeps the state, PKCE, CSRF and callback-url cookies", () => {
    const request = new NextRequest(`${ORIGIN}/api/auth/callback/github?code=c&state=s`, {
      headers: {
        cookie: `${SESSION}=revoked; ${FLOW_COOKIES}; ${SESSION}.0=chunk; ${SESSION}.1=chunk`,
        "user-agent": "browser",
      },
    });

    const forwarded = withoutSessionCookies(request);

    expect(forwarded).toBeInstanceOf(NextRequest);
    expect(forwarded.headers.get("cookie")).toBe(FLOW_COOKIES);
    expect(forwarded.cookies.get("vibeaudit.state")?.value).toBe("state-value");
    expect(forwarded.cookies.get("vibeaudit.pkce.code_verifier")?.value).toBe("pkce-value");
    expect(forwarded.headers.get("user-agent")).toBe("browser");
    expect(forwarded.url).toBe(request.url);
    expect(forwarded.nextUrl.pathname).toBe("/api/auth/callback/github");
    // The original request is left as it came.
    expect(request.headers.get("cookie")).toContain(`${SESSION}=revoked`);
  });

  it("removes the cookie header when only session cookies were sent", () => {
    const request = new NextRequest(`${ORIGIN}/api/auth/callback/github`, {
      headers: { cookie: `${SESSION}=revoked` },
    });

    expect(withoutSessionCookies(request).headers.has("cookie")).toBe(false);
  });

  it("keeps the method and the body of a form_post callback", async () => {
    const request = new NextRequest(`${ORIGIN}/api/auth/callback/github`, {
      method: "POST",
      headers: {
        cookie: `${SESSION}=revoked; ${FLOW_COOKIES}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: "oauth-code", state: "oauth-state" }),
    });

    const forwarded = withoutSessionCookies(request);

    expect(forwarded.method).toBe("POST");
    expect(await forwarded.text()).toBe("code=oauth-code&state=oauth-state");
  });
});

describe("sessionCookieDeletions", () => {
  it("clears each stripped cookie, with Secure for a __Secure- name", () => {
    expect(
      sessionCookieDeletions(
        ["vibeaudit.session-token", "__Secure-vibeaudit.session-token.0"],
        []
      )
    ).toEqual([
      "vibeaudit.session-token=; Max-Age=0; Path=/",
      "__Secure-vibeaudit.session-token.0=; Max-Age=0; Path=/; Secure",
    ]);
  });

  // The browser ignores a __Host- Set-Cookie without Secure, so the deletion
  // would leave the cookie in place.
  it("clears a __Host- name with Secure", () => {
    expect(
      sessionCookieDeletions(
        ["__Host-vibeaudit.session-token", "__Host-vibeaudit.session-token.1"],
        []
      )
    ).toEqual([
      "__Host-vibeaudit.session-token=; Max-Age=0; Path=/; Secure",
      "__Host-vibeaudit.session-token.1=; Max-Age=0; Path=/; Secure",
    ]);
  });

  it("leaves out the names the response sets already", () => {
    expect(
      sessionCookieDeletions(
        [SESSION, `${SESSION}.1`],
        [
          `${SESSION}=new-session; Path=/; HttpOnly; SameSite=Lax`,
          "vibeaudit.state=; Max-Age=0; Path=/",
        ]
      )
    ).toEqual([`${SESSION}.1=; Max-Age=0; Path=/`]);
  });

  it("clears nothing when nothing was stripped", () => {
    expect(sessionCookieDeletions([], [`${SESSION}=x; Path=/`])).toEqual([]);
  });
});

describe("/api/auth/[...nextauth] session check", () => {
  function callback(cookie?: string, method: "GET" | "POST" = "GET") {
    return new NextRequest(`${ORIGIN}/api/auth/callback/github?code=c&state=s`, {
      method,
      headers: cookie ? { cookie } : {},
    });
  }

  function forwardedRequest(): NextRequest {
    return mocks.handler.mock.calls[0][0] as NextRequest;
  }

  it("hands a revoked callback to NextAuth without the session cookie, with the state and PKCE cookies", async () => {
    mocks.findUser.mockResolvedValue({ sessionVersion: 3 });
    const token = await sessionToken(signedInClaims());
    mocks.handler.mockResolvedValue(new Response(null, { status: 302 }));

    await GET(callback(`${SESSION}=${token}; ${FLOW_COOKIES}`));

    const forwarded = forwardedRequest();
    expect(forwarded.cookies.has(SESSION)).toBe(false);
    expect(forwarded.headers.get("cookie")).toBe(FLOW_COOKIES);
    expect(mocks.logAuth).toHaveBeenCalledWith("oauth_revoked_session_stripped", {
      reason: "version_changed",
    });
  });

  it("does the same on POST, and keeps the body", async () => {
    mocks.findUser.mockResolvedValue(null);
    const token = await sessionToken(signedInClaims());
    mocks.handler.mockResolvedValue(new Response(null, { status: 302 }));

    const request = new NextRequest(`${ORIGIN}/api/auth/callback/github`, {
      method: "POST",
      headers: {
        cookie: `${SESSION}=${token}; ${FLOW_COOKIES}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: "oauth-code", state: "oauth-state" }),
    });
    await POST(request);

    const forwarded = forwardedRequest();
    expect(forwarded.cookies.has(SESSION)).toBe(false);
    expect(await forwarded.text()).toBe("code=oauth-code&state=oauth-state");
  });

  it("clears the stripped cookie in the browser, after NextAuth's own cookies", async () => {
    mocks.findUser.mockResolvedValue({ sessionVersion: 3 });
    const token = await sessionToken(signedInClaims());
    mocks.handler.mockResolvedValue(
      new Response("body", {
        status: 302,
        statusText: "Found",
        headers: {
          Location: `${ORIGIN}/dashboard`,
          "Set-Cookie": "vibeaudit.state=; Max-Age=0; Path=/",
        },
      })
    );

    const response = await GET(callback(`${SESSION}=${token}; ${FLOW_COOKIES}`));

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/dashboard`);
    expect(response.headers.getSetCookie()).toEqual([
      "vibeaudit.state=; Max-Age=0; Path=/",
      `${SESSION}=; Max-Age=0; Path=/`,
    ]);
    expect(await response.text()).toBe("body");
  });

  it("adds no clearing for a name the response sets: the new session of the GitHub identity", async () => {
    mocks.findUser.mockResolvedValue({ sessionVersion: 3 });
    const token = await sessionToken(signedInClaims());
    const nextAuthResponse = new Response(null, {
      status: 302,
      headers: { "Set-Cookie": `${SESSION}=new-session; Path=/; HttpOnly` },
    });
    mocks.handler.mockResolvedValue(nextAuthResponse);

    const response = await GET(callback(`${SESSION}=${token}`));

    expect(response).toBe(nextAuthResponse);
  });

  it("keeps the clearing on a refusal redirect", async () => {
    mocks.findUser.mockResolvedValue({ sessionVersion: 3 });
    const token = await sessionToken(signedInClaims());
    mocks.handler.mockImplementation(async () => {
      markOAuthRefusal("signup_closed");
      return new Response(null, {
        status: 302,
        headers: { "Set-Cookie": "vibeaudit.pkce.code_verifier=; Max-Age=0; Path=/" },
      });
    });

    const response = await GET(callback(`${SESSION}=${token}; ${FLOW_COOKIES}`));

    expect(response.headers.get("location")).toBe("/auth/error?reason=signup_closed");
    expect(response.headers.getSetCookie()).toEqual([
      "vibeaudit.pkce.code_verifier=; Max-Age=0; Path=/",
      `${SESSION}=; Max-Age=0; Path=/`,
    ]);
  });

  it("hands a valid cookie to the adapter as the linking session, and forwards the request as it came", async () => {
    const token = await sessionToken(signedInClaims());
    let linking: ReturnType<typeof getLinkingSession> = null;
    const nextAuthResponse = new Response(null, { status: 302 });
    mocks.handler.mockImplementation(async () => {
      linking = getLinkingSession();
      return nextAuthResponse;
    });
    const request = callback(`${SESSION}=${token}; ${FLOW_COOKIES}`);

    const response = await GET(request);

    expect(linking).toEqual({ userId: "user-1", sessionVersion: 2 });
    expect(forwardedRequest()).toBe(request);
    expect(response).toBe(nextAuthResponse);
    expect(mocks.logAuth).not.toHaveBeenCalled();
  });

  // A password sign-in links no account: the token takes the version that
  // authorize read with the hash it checked, not the version of the old cookie.
  it("sets no linking session on the credentials callback", async () => {
    const token = await sessionToken(signedInClaims());
    let linking: ReturnType<typeof getLinkingSession> = null;
    mocks.handler.mockImplementation(async () => {
      linking = getLinkingSession();
      return new Response(null, { status: 302 });
    });
    const request = new NextRequest(`${ORIGIN}/api/auth/callback/credentials`, {
      method: "POST",
      headers: { cookie: `${SESSION}=${token}; ${FLOW_COOKIES}` },
      body: "email=a%40b.c&password=x",
    });

    await POST(request);

    expect(mocks.handler).toHaveBeenCalledTimes(1);
    expect(linking).toBeNull();
  });

  it("stops the callback on a database error: 302 to /auth/error, NextAuth never runs", async () => {
    mocks.findUser.mockRejectedValue(new TypeError("connection refused"));
    const token = await sessionToken(signedInClaims());

    const response = await GET(callback(`${SESSION}=${token}; ${FLOW_COOKIES}`));

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/auth/error");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mocks.handler).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledWith("oauth_session_prevalidation_failed", {
      errorName: "TypeError",
      error: "connection refused",
    });
  });

  it("checks nothing outside the callback paths", async () => {
    const token = await sessionToken(signedInClaims());
    const nextAuthResponse = new Response("{}", { status: 200 });
    mocks.handler.mockResolvedValue(nextAuthResponse);
    const request = new NextRequest(`${ORIGIN}/api/auth/session`, {
      headers: { cookie: `${SESSION}=${token}` },
    });

    const response = await GET(request);

    expect(mocks.findUser).not.toHaveBeenCalled();
    expect(forwardedRequest()).toBe(request);
    expect(response).toBe(nextAuthResponse);
  });
});

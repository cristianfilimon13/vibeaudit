import { describe, it, expect } from "vitest";

import {
  isOriginCheckExempt,
  isPublicApiPath,
  matchesPathPrefix,
  ORIGIN_CHECK_EXEMPT_PREFIXES,
  PUBLIC_API_PREFIXES,
} from "@/lib/public-surfaces";

describe("matchesPathPrefix", () => {
  const pages = ["/auth/login"];

  it("matches the prefix itself", () => {
    expect(matchesPathPrefix("/auth/login", pages)).toBe(true);
  });

  it("matches a path below the prefix", () => {
    expect(matchesPathPrefix("/auth/login/x", pages)).toBe(true);
  });

  it("does not match a longer name that shares the prefix", () => {
    expect(matchesPathPrefix("/auth/loginX", pages)).toBe(false);
  });

  it("matches /api with the /api prefix", () => {
    expect(matchesPathPrefix("/api", ["/api"])).toBe(true);
  });
});

describe("isPublicApiPath", () => {
  it("matches an exact public prefix", () => {
    expect(isPublicApiPath("/api/health")).toBe(true);
    expect(isPublicApiPath("/api/auth")).toBe(true);
  });

  it("matches a public prefix with a query string", () => {
    expect(isPublicApiPath("/api/health?ready=1")).toBe(true);
  });

  it("matches a sub-path under a public prefix", () => {
    expect(isPublicApiPath("/api/auth/login")).toBe(true);
    expect(isPublicApiPath("/api/webhooks/github")).toBe(true);
  });

  it("does not match a longer name that merely shares the prefix", () => {
    expect(isPublicApiPath("/api/healthcheck")).toBe(false);
    expect(isPublicApiPath("/api/authz")).toBe(false);
    expect(isPublicApiPath("/api/webhooksx")).toBe(false);
  });

  it("does not match a protected route", () => {
    expect(isPublicApiPath("/api/projects")).toBe(false);
    expect(isPublicApiPath("/api/runs/123/findings")).toBe(false);
    expect(isPublicApiPath("/api/admin/users")).toBe(false);
  });

  it("opens exactly sign-in, webhooks and the health probe", () => {
    expect(PUBLIC_API_PREFIXES).toEqual([
      "/api/auth",
      "/api/webhooks",
      "/api/health",
    ]);
  });
});

describe("isOriginCheckExempt", () => {
  it("exempts exactly the webhooks and the Auth.js actions", () => {
    expect(ORIGIN_CHECK_EXEMPT_PREFIXES).toEqual([
      "/api/webhooks",
      "/api/auth/signin",
      "/api/auth/signout",
      "/api/auth/callback",
      "/api/auth/session",
    ]);
  });

  it.each([
    "/api/webhooks/github",
    "/api/auth/signin",
    "/api/auth/signin/github",
    "/api/auth/signout",
    "/api/auth/callback/github",
    "/api/auth/callback/credentials",
    "/api/auth/session",
    "/api/auth/session?update=1",
  ])("exempts %s", (pathname) => {
    expect(isOriginCheckExempt(pathname)).toBe(true);
  });

  it.each([
    "/api/auth",
    "/api/auth/register",
    "/api/auth/connected-accounts/github",
    "/api/auth/csrf",
    "/api/auth/sessions",
    "/api/auth/callbacks/github",
    "/api/webhooksx",
    "/api/health",
    "/api/projects",
    "/dashboard",
  ])("checks %s", (pathname) => {
    expect(isOriginCheckExempt(pathname)).toBe(false);
  });
});

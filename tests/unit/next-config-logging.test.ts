import { describe, expect, it } from "vitest";
import { ignoreLoggingIncomingRequests } from "next/dist/server/dev/log-requests";

import nextConfig from "../../next.config";

// `next dev` logs every incoming request with its query string. GitHub's
// redirect to /settings/github-app carries the one-time manifest code, which
// stays redeemable when the state check fails, so that request is not logged.
function ignored(url: string): boolean {
  return ignoreLoggingIncomingRequests(
    { url } as Parameters<typeof ignoreLoggingIncomingRequests>[0],
    nextConfig.logging
  );
}

describe("next.config logging", () => {
  it("does not log GitHub's redirect to the manifest result page", () => {
    expect(ignored("/settings/github-app?code=abc123&state=def456")).toBe(true);
    expect(ignored("/settings/github-app?_rsc=1x2y&code=abc123&state=def456")).toBe(
      true
    );
  });

  it("does not log the sign-in redirect that carries the code back", () => {
    // Without a session, src/proxy.ts sends the request to /auth/login with
    // the original path and query as the only parameter, callbackUrl.
    expect(
      ignored(
        "/auth/login?callbackUrl=%2Fsettings%2Fgithub-app%3Fcode%3Dc0de%26state%3Dst4te"
      )
    ).toBe(true);
  });

  it("does not log a sign-in URL where callbackUrl follows other parameters", () => {
    // The request query kept in front of callbackUrl, as on a login URL built
    // from a clone of the request URL.
    const signInUrl = new URL(
      "http://localhost:3135/settings/github-app?code=abc123&state=def456"
    );
    signInUrl.pathname = "/auth/login";
    signInUrl.searchParams.set(
      "callbackUrl",
      "/settings/github-app?code=abc123&state=def456"
    );

    expect(ignored(`${signInUrl.pathname}${signInUrl.search}`)).toBe(true);
  });

  it("still logs every other request", () => {
    expect(ignored("/auth/login")).toBe(false);
    expect(ignored("/auth/login?callbackUrl=%2Fsettings")).toBe(false);
    expect(ignored("/auth/login?callbackUrl=%2Fdashboard")).toBe(false);
    expect(ignored("/settings")).toBe(false);
    expect(ignored("/settings?tab=integrations")).toBe(false);
    expect(ignored("/settings/github-apps")).toBe(false);
    expect(ignored("/api/integrations/github/manifest")).toBe(false);
  });
});

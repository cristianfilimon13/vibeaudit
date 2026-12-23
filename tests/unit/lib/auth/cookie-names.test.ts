// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UserRole } from "@/generated/prisma";
import { sessionCookieNames } from "@/lib/auth/cookie-names";

describe("sessionCookieNames", () => {
  it("uses the __Host- prefix and secure cookies on an https URL", () => {
    expect(sessionCookieNames("https://x.example")).toEqual({
      sessionToken: "__Host-vibeaudit.session-token",
      csrfToken: "__Host-vibeaudit.csrf-token",
      callbackUrl: "__Host-vibeaudit.callback-url",
      manifestState: "__Host-vibeaudit.github-app-state",
      pkceCodeVerifier: "__Host-vibeaudit.pkce.code_verifier",
      state: "__Host-vibeaudit.state",
      nonce: "__Host-vibeaudit.nonce",
      secure: true,
    });
  });

  it("uses plain names and non-secure cookies on an http URL", () => {
    expect(sessionCookieNames("http://localhost:3135")).toEqual({
      sessionToken: "vibeaudit.session-token",
      csrfToken: "vibeaudit.csrf-token",
      callbackUrl: "vibeaudit.callback-url",
      manifestState: "vibeaudit.github-app-state",
      pkceCodeVerifier: "vibeaudit.pkce.code_verifier",
      state: "vibeaudit.state",
      nonce: "vibeaudit.nonce",
      secure: false,
    });
  });

  it("gives no name the __Secure- prefix, which a sibling host can set", () => {
    const { secure, ...names } = sessionCookieNames("https://x.example");

    expect(secure).toBe(true);
    for (const name of Object.values(names)) {
      expect(name).toMatch(/^__Host-/);
    }
  });

  it("uses plain names when no URL is configured", () => {
    expect(sessionCookieNames(undefined)).toEqual(
      sessionCookieNames("http://localhost:3135")
    );
    expect(sessionCookieNames("")).toEqual(
      sessionCookieNames("http://localhost:3135")
    );
  });

  it("treats the scheme case-insensitively, as URL parsing does", () => {
    expect(sessionCookieNames("HTTPS://X.EXAMPLE").secure).toBe(true);
  });

  it("only looks at the scheme, not at an https URL later in the string", () => {
    expect(
      sessionCookieNames("http://x.example/?next=https://y.example").secure
    ).toBe(false);
  });
});

describe("auth.config cookie wiring", () => {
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

  async function loadCookieConfig() {
    const authConfig = (await import("@/lib/auth.config")).default;
    return {
      sessionToken: authConfig.cookies.sessionToken.name,
      csrfToken: authConfig.cookies.csrfToken.name,
      callbackUrl: authConfig.cookies.callbackUrl.name,
      pkceCodeVerifier: authConfig.cookies.pkceCodeVerifier.name,
      state: authConfig.cookies.state.name,
      nonce: authConfig.cookies.nonce.name,
      secure: authConfig.useSecureCookies,
    };
  }

  // The names Auth.js writes. The manifest state cookie is the app's own.
  function authJsCookieNames(appUrl: string | undefined) {
    const names = sessionCookieNames(appUrl);
    return {
      sessionToken: names.sessionToken,
      csrfToken: names.csrfToken,
      callbackUrl: names.callbackUrl,
      pkceCodeVerifier: names.pkceCodeVerifier,
      state: names.state,
      nonce: names.nonce,
      secure: names.secure,
    };
  }

  // The Set-Cookie header Auth.js wrote for one cookie name.
  function setCookieFor(response: Response, name: string): string {
    const header = response.headers
      .getSetCookie()
      .find((value) => value.startsWith(`${name}=`));
    expect(header, `Set-Cookie for ${name}`).toBeDefined();
    return header!;
  }

  // The `name=value` pair a browser sends back for a Set-Cookie header.
  function cookiePair(setCookie: string): string {
    return setCookie.split(";")[0];
  }

  it("names the Auth.js cookies from AUTH_URL", async () => {
    process.env.AUTH_URL = "https://audit.example";

    expect(await loadCookieConfig()).toEqual(
      authJsCookieNames("https://audit.example")
    );
  });

  it("prefers AUTH_URL over NEXT_PUBLIC_APP_URL", async () => {
    process.env.AUTH_URL = "http://localhost:3135";
    process.env.NEXT_PUBLIC_APP_URL = "https://audit.example";

    expect(await loadCookieConfig()).toEqual(
      authJsCookieNames("http://localhost:3135")
    );
  });

  it("falls back to NEXT_PUBLIC_APP_URL when AUTH_URL is unset", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://audit.example";

    expect(await loadCookieConfig()).toEqual(
      authJsCookieNames("https://audit.example")
    );
  });

  it("treats an empty AUTH_URL as unset, as env.ts does", async () => {
    process.env.AUTH_URL = "";
    process.env.NEXT_PUBLIC_APP_URL = "https://audit.example";

    expect(await loadCookieConfig()).toEqual(
      authJsCookieNames("https://audit.example")
    );
  });

  it("uses plain, non-secure cookies when neither URL is set", async () => {
    expect(await loadCookieConfig()).toEqual(authJsCookieNames(undefined));
  });

  it("keeps the prefixed cookies Secure when TLS ends before the app (plain-http request)", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://audit.example";

    const [{ Auth }, authConfigModule] = await Promise.all([
      import("@auth/core"),
      import("@/lib/auth.config"),
    ]);
    const response = await Auth(
      new Request("http://internal:3135/api/auth/csrf"),
      {
        ...authConfigModule.default,
        basePath: "/api/auth",
        secret: "test-secret",
        providers: [],
      }
    );
    const setCookie = response.headers.get("set-cookie") ?? "";

    // A __Host- cookie without Secure is dropped by the browser.
    expect(setCookie).toMatch(/^__Host-vibeaudit\.csrf-token=/);
    expect(setCookie).toMatch(/;\s*Secure/i);
  });

  it("writes the __Host- session and callback-url cookies with Path=/, Secure and no Domain", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://audit.example";

    const [{ Auth }, { default: Credentials }, authConfigModule] =
      await Promise.all([
        import("@auth/core"),
        import("@auth/core/providers/credentials"),
        import("@/lib/auth.config"),
      ]);
    const config = {
      ...authConfigModule.default,
      basePath: "/api/auth",
      secret: "test-secret",
      providers: [
        Credentials({
          credentials: { email: {} },
          authorize: async () => ({
            id: "user-1",
            email: "owner@audit.example",
            role: UserRole.USER,
          }),
        }),
      ],
    };
    const names = sessionCookieNames("https://audit.example");

    // A password sign-in, as the login form sends it: the CSRF cookie and
    // token first, then the credentials callback. TLS ends before the app.
    const csrfResponse = await Auth(
      new Request("http://internal:3135/api/auth/csrf"),
      config
    );
    const { csrfToken } = (await csrfResponse.json()) as { csrfToken: string };
    const response = await Auth(
      new Request("http://internal:3135/api/auth/callback/credentials", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: cookiePair(setCookieFor(csrfResponse, names.csrfToken)),
        },
        body: new URLSearchParams({
          csrfToken,
          email: "owner@audit.example",
          callbackUrl: "/dashboard",
        }),
      }),
      config
    );

    // A browser drops a __Host- cookie without Secure, with a Path other
    // than /, or with a Domain.
    for (const name of [names.sessionToken, names.callbackUrl]) {
      expect(name).toMatch(/^__Host-/);
      const setCookie = setCookieFor(response, name);
      expect(setCookie).toMatch(/;\s*Path=\/(;|$)/i);
      expect(setCookie).toMatch(/;\s*Secure(;|$)/i);
      expect(setCookie).not.toMatch(/;\s*Domain=/i);
    }
  });

  // The GitHub callback links a new GitHub identity to the signed-in user, and
  // the PKCE verifier cookie proves that this browser started the flow. A
  // `__Secure-` verifier could be planted by another host on the same domain.
  it("writes the GitHub sign-in check cookies as __Host- with Path=/, Secure and no Domain", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://audit.example";

    const [{ Auth }, { default: GitHub }, authConfigModule] = await Promise.all([
      import("@auth/core"),
      import("@auth/core/providers/github"),
      import("@/lib/auth.config"),
    ]);
    const config = {
      ...authConfigModule.default,
      basePath: "/api/auth",
      secret: "test-secret",
      providers: [GitHub({ clientId: "client-id", clientSecret: "client-secret" })],
    };
    const names = sessionCookieNames("https://audit.example");

    // The sign-in button posts the CSRF token; Auth.js answers with the
    // redirect to github.com and the check cookies. No request leaves the test.
    const csrfResponse = await Auth(
      new Request("http://internal:3135/api/auth/csrf"),
      config
    );
    const { csrfToken } = (await csrfResponse.json()) as { csrfToken: string };
    const response = await Auth(
      new Request("http://internal:3135/api/auth/signin/github", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: cookiePair(setCookieFor(csrfResponse, names.csrfToken)),
        },
        body: new URLSearchParams({ csrfToken, callbackUrl: "/dashboard" }),
      }),
      config
    );

    expect(response.headers.get("location")).toMatch(
      /^https:\/\/github\.com\/login\/oauth\/authorize\?/
    );
    const setCookie = setCookieFor(response, names.pkceCodeVerifier);
    expect(names.pkceCodeVerifier).toMatch(/^__Host-/);
    expect(setCookie).toMatch(/;\s*Path=\/(;|$)/i);
    expect(setCookie).toMatch(/;\s*Secure(;|$)/i);
    expect(setCookie).not.toMatch(/;\s*Domain=/i);
    // No cookie of the flow keeps a prefix another host can set.
    for (const header of response.headers.getSetCookie()) {
      expect(header).not.toMatch(/^__Secure-/);
    }
  });
});

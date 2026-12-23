import { beforeEach, describe, expect, it } from "vitest";

import {
  LAST_SIGNIN_PROVIDER_COOKIE,
  readLastSigninProvider,
  setLastSigninProviderCookie,
} from "@/lib/auth/last-signin-cookie";

describe("last sign-in provider cookie", () => {
  const writes: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    writes.length = 0;
    process.env.NODE_ENV = "test";
  });

  it("names the cookie with the vibeaudit prefix", () => {
    expect(LAST_SIGNIN_PROVIDER_COOKIE).toBe("vibeaudit.last-signin-provider");
  });

  it("writes a client-readable cookie for GitHub sign-in", () => {
    setLastSigninProviderCookie(
      {
        set: (options) => writes.push(options),
      },
      "github"
    );

    expect(writes[0]).toMatchObject({
      name: LAST_SIGNIN_PROVIDER_COOKIE,
      value: "github",
      httpOnly: false,
      sameSite: "lax",
      maxAge: 15_552_000,
      path: "/",
      secure: false,
    });
  });

  it("writes GitHub and credentials provider values", () => {
    setLastSigninProviderCookie({ set: (options) => writes.push(options) }, "github");
    setLastSigninProviderCookie(
      { set: (options) => writes.push(options) },
      "credentials"
    );

    expect(writes.map((write) => write.value)).toEqual([
      "github",
      "credentials",
    ]);
  });

  it("reads known providers and ignores unknown values", () => {
    expect(
      readLastSigninProvider({
        get: () => ({ value: "github" }),
      })
    ).toBe("github");
    expect(
      readLastSigninProvider({
        get: () => ({ value: "saml" }),
      })
    ).toBeNull();
  });
});

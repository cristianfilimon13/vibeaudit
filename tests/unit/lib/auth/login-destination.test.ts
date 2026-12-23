import { describe, expect, it } from "vitest";

import { loginDestination, sameOriginPath } from "@/lib/auth/login-destination";

const ORIGIN = "http://localhost:3135";

// Each of these leaves this origin, or resolves to a path the browser reads as
// another host.
const FOREIGN = [
  "https://evil.example/phish",
  "//evil.example",
  "/\\evil.example",
  "/\t/evil.example",
  "javascript:alert(document.domain)",
  " javascript:alert(document.domain)",
  "http://localhost:3136/settings",
  // These resolve on this origin, but to a path that starts with `//`.
  // The browser reads that path again as a protocol-relative URL.
  "/.//evil.example/phish",
  "/x/..//evil.example/phish",
  "/./\\evil.example/phish",
  `${ORIGIN}//evil.example/phish`,
  // `//` with no host does not parse a second time.
  "/.//",
];

// The browser keeps the URL fragment on the login page, but the server never
// sees it: the proxy and the (dashboard) layout redirect without it. The
// helper puts `#integrations` back into the destination after sign-in.
describe("loginDestination", () => {
  describe("without a callbackUrl (the layout's redirect for an invalid cookie)", () => {
    it.each([null, ""])("goes to the Integrations tab when the hash is #integrations (%j)", (callbackUrl) => {
      expect(loginDestination(callbackUrl, "#integrations", ORIGIN)).toBe("/settings#integrations");
    });

    it.each([
      [null, ""],
      [null, "#account"],
      ["", ""],
      ["", "#account"],
      [null, "#"],
    ])("goes to the dashboard for any other hash (%j, %j)", (callbackUrl, hash) => {
      expect(loginDestination(callbackUrl, hash, ORIGIN)).toBe("/dashboard");
    });
  });

  describe("with a /settings callbackUrl (the proxy's redirect without a cookie)", () => {
    it.each([
      ["/settings", "#integrations", "/settings#integrations"],
      ["/settings", "#notifications", "/settings#notifications"],
      ["/settings?from=email", "#integrations", "/settings?from=email#integrations"],
    ])("appends the hash: %j + %j", (callbackUrl, hash, expected) => {
      expect(loginDestination(callbackUrl, hash, ORIGIN)).toBe(expected);
    });

    it.each([
      ["/settings", ""],
      ["/settings", "#"],
      ["/settings?from=email", ""],
    ])("keeps the callbackUrl when the hash is empty (%j, %j)", (callbackUrl, hash) => {
      expect(loginDestination(callbackUrl, hash, ORIGIN)).toBe(callbackUrl);
    });

    it("keeps a callbackUrl that already has a fragment", () => {
      expect(loginDestination("/settings#account", "#integrations", ORIGIN)).toBe("/settings#account");
    });
  });

  describe("with any other callbackUrl", () => {
    it.each([
      ["/settings/api-keys", "#integrations"],
      ["/settings/api-keys", ""],
      ["/dashboard", "#integrations"],
      ["/dashboard", ""],
      ["/projects/x", "#integrations"],
      ["/settingsx", "#integrations"],
    ])("returns the callbackUrl unchanged (%j, %j)", (callbackUrl, hash) => {
      expect(loginDestination(callbackUrl, hash, ORIGIN)).toBe(callbackUrl);
    });
  });

  // The password path hands the result to `window.location.assign`, which
  // follows any URL, `javascript:` included. A callbackUrl that leaves this
  // origin is dropped, as if the query string had none.
  describe("with a callbackUrl that leaves this origin", () => {
    it.each(FOREIGN)("goes to the dashboard without a hash (%j)", (callbackUrl) => {
      expect(loginDestination(callbackUrl, "", ORIGIN)).toBe("/dashboard");
    });

    it.each(FOREIGN)("goes to the Integrations tab with #integrations (%j)", (callbackUrl) => {
      expect(loginDestination(callbackUrl, "#integrations", ORIGIN)).toBe(
        "/settings#integrations"
      );
    });
  });

  describe("with an absolute callbackUrl on this origin", () => {
    it.each([
      [`${ORIGIN}/settings`, "#integrations", "/settings#integrations"],
      [`${ORIGIN}/projects/x?tab=runs`, "", "/projects/x?tab=runs"],
      [`${ORIGIN}/settings#account`, "#integrations", "/settings#account"],
    ])("keeps the path on this origin: %j + %j", (callbackUrl, hash, expected) => {
      expect(loginDestination(callbackUrl, hash, ORIGIN)).toBe(expected);
    });
  });
});

// The GitHub setup callback checks its `state` with the same function.
describe("sameOriginPath", () => {
  it.each([
    ["/settings", "/settings"],
    ["/settings?from=email", "/settings?from=email"],
    ["/settings#account", "/settings#account"],
    ["/projects/new", "/projects/new"],
    [`${ORIGIN}/projects/x?tab=runs`, "/projects/x?tab=runs"],
    [`${ORIGIN}/settings#account`, "/settings#account"],
  ])("keeps the path, query and fragment on this origin (%j)", (callbackUrl, expected) => {
    expect(sameOriginPath(callbackUrl, ORIGIN)).toBe(expected);
  });

  it.each(FOREIGN)("returns null for a URL that leaves this origin (%j)", (callbackUrl) => {
    expect(sameOriginPath(callbackUrl, ORIGIN)).toBeNull();
  });

  it("returns null for an absolute URL on another origin", () => {
    expect(sameOriginPath("https://evil.example/projects/new", ORIGIN)).toBeNull();
  });
});

// @vitest-environment node
import { describe, expect, it } from "vitest";

import { checkSameOrigin } from "@/lib/net/same-origin";

const INSTANCE = "https://audit.example.com";

function check(input: {
  method?: string;
  pathname?: string;
  origin?: string | null;
  secFetchSite?: string | null;
  instanceOrigin?: string | null;
}) {
  return checkSameOrigin({
    method: input.method ?? "POST",
    pathname: input.pathname ?? "/api/projects",
    origin: input.origin ?? null,
    secFetchSite: input.secFetchSite ?? null,
    instanceOrigin: input.instanceOrigin === undefined ? INSTANCE : input.instanceOrigin,
  });
}

describe("checkSameOrigin", () => {
  describe("methods that change nothing", () => {
    it.each(["GET", "HEAD", "OPTIONS"])("passes a cross-site %s", (method) => {
      expect(
        check({ method, origin: "https://evil.example", secFetchSite: "cross-site" })
      ).toEqual({ ok: true });
    });
  });

  describe("state-changing methods", () => {
    it.each(["POST", "PUT", "PATCH", "DELETE"])("refuses a %s from another origin", (method) => {
      expect(check({ method, origin: "https://evil.example" })).toEqual({
        ok: false,
        reason: "origin_mismatch",
      });
    });

    it("checks a method it does not know", () => {
      expect(check({ method: "PROPFIND", origin: "https://evil.example" })).toEqual({
        ok: false,
        reason: "origin_mismatch",
      });
    });
  });

  describe("exempt paths", () => {
    it.each([
      "/api/webhooks/github",
      "/api/auth/signin/github",
      "/api/auth/signout",
      "/api/auth/callback/github",
      "/api/auth/callback/credentials",
      "/api/auth/session",
    ])("passes a cross-site POST to %s", (pathname) => {
      expect(
        check({ pathname, origin: "https://evil.example", secFetchSite: "cross-site" })
      ).toEqual({ ok: true });
    });

    it.each(["/api/auth/register", "/api/auth/connected-accounts/github"])(
      "checks %s, an app route under /api/auth",
      (pathname) => {
        expect(check({ pathname, origin: "https://evil.example" })).toEqual({
          ok: false,
          reason: "origin_mismatch",
        });
      }
    );

    it("checks a page path", () => {
      expect(check({ pathname: "/dashboard", origin: "https://evil.example" })).toEqual({
        ok: false,
        reason: "origin_mismatch",
      });
    });
  });

  describe("Sec-Fetch-Site", () => {
    it.each(["cross-site", "same-site"])("refuses %s, even with the instance Origin", (site) => {
      expect(check({ secFetchSite: site, origin: INSTANCE })).toEqual({
        ok: false,
        reason: "sec_fetch_site",
      });
    });

    it("refuses a value it does not know", () => {
      expect(check({ secFetchSite: "Same-Origin" })).toEqual({
        ok: false,
        reason: "sec_fetch_site",
      });
    });

    it("passes same-origin with the instance Origin", () => {
      expect(check({ secFetchSite: "same-origin", origin: INSTANCE })).toEqual({ ok: true });
    });

    it("passes none (a request the user started) without an Origin", () => {
      expect(check({ secFetchSite: "none" })).toEqual({ ok: true });
    });

    it("still compares the Origin after same-origin", () => {
      expect(check({ secFetchSite: "same-origin", origin: "https://evil.example" })).toEqual({
        ok: false,
        reason: "origin_mismatch",
      });
    });
  });

  describe("Origin", () => {
    it("refuses Origin: null (a sandboxed frame)", () => {
      expect(check({ origin: "null" })).toEqual({ ok: false, reason: "origin_null" });
    });

    it("refuses an Origin that is not a URL", () => {
      expect(check({ origin: "evil.example" })).toEqual({
        ok: false,
        reason: "origin_unparsable",
      });
      expect(check({ origin: "" })).toEqual({ ok: false, reason: "origin_unparsable" });
    });

    it("refuses every Origin when the instance origin is unknown", () => {
      expect(check({ origin: INSTANCE, instanceOrigin: null })).toEqual({
        ok: false,
        reason: "instance_origin_unknown",
      });
    });

    it("refuses another scheme or port on the same host", () => {
      expect(check({ origin: "http://audit.example.com" })).toEqual({
        ok: false,
        reason: "origin_mismatch",
      });
      expect(check({ origin: "https://audit.example.com:8443" })).toEqual({
        ok: false,
        reason: "origin_mismatch",
      });
    });

    it("refuses 127.0.0.1 for an instance on localhost", () => {
      expect(
        check({ origin: "http://127.0.0.1:3135", instanceOrigin: "http://localhost:3135" })
      ).toEqual({ ok: false, reason: "origin_mismatch" });
    });

    it("compares origins, so capitals in the host and a default port do not count", () => {
      expect(check({ origin: "https://AUDIT.example.com:443" })).toEqual({ ok: true });
      expect(
        check({ origin: "https://audit.example.com", instanceOrigin: "https://Audit.Example.com:443" })
      ).toEqual({ ok: true });
    });
  });

  describe("no browser headers", () => {
    it("passes a request with neither Origin nor Sec-Fetch-Site", () => {
      expect(check({})).toEqual({ ok: true });
    });

    it("passes it even when the instance origin is unknown", () => {
      expect(check({ instanceOrigin: null })).toEqual({ ok: true });
    });
  });
});

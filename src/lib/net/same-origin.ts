import { isOriginCheckExempt } from "@/lib/public-surfaces";

// The same-origin rule for state-changing requests. A browser sends Origin
// (and Sec-Fetch-Site) on every POST, PUT, PATCH and DELETE, so a request from
// another site shows it here, cookie or not. A request with neither header is
// not from a browser (curl, the GitHub webhook, a script with a token) and
// carries no ambient session to abuse, so it passes. Pure: the proxy runs it on
// every request.

export type SameOriginRefusal =
  | "sec_fetch_site"
  | "origin_null"
  | "origin_unparsable"
  | "instance_origin_unknown"
  | "origin_mismatch";

export type SameOriginVerdict = { ok: true } | { ok: false; reason: SameOriginRefusal };

// Exact, upper-case match: a method spelled any other way is checked.
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// `none` is a request the user started (a typed URL, a bookmark).
const ALLOWED_FETCH_SITES = new Set(["same-origin", "none"]);

function originOf(url: string | null): string | null {
  return url !== null && URL.canParse(url) ? new URL(url).origin : null;
}

export function checkSameOrigin(input: {
  method: string;
  pathname: string;
  origin: string | null;
  secFetchSite: string | null;
  instanceOrigin: string | null;
}): SameOriginVerdict {
  if (SAFE_METHODS.has(input.method)) return { ok: true };
  if (isOriginCheckExempt(input.pathname)) return { ok: true };

  if (input.secFetchSite !== null && !ALLOWED_FETCH_SITES.has(input.secFetchSite)) {
    return { ok: false, reason: "sec_fetch_site" };
  }

  if (input.origin !== null) {
    // An opaque origin: a sandboxed frame, a data: URL, a cross-origin redirect.
    if (input.origin === "null") return { ok: false, reason: "origin_null" };
    const requestOrigin = originOf(input.origin);
    if (requestOrigin === null) return { ok: false, reason: "origin_unparsable" };
    // Compare URL.origin on both sides: a default port and capitals in the
    // host do not count.
    const expected = originOf(input.instanceOrigin);
    if (expected === null) return { ok: false, reason: "instance_origin_unknown" };
    if (requestOrigin !== expected) return { ok: false, reason: "origin_mismatch" };
  }

  return { ok: true };
}

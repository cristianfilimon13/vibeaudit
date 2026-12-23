// Single source of truth for the API paths the proxy treats differently.
//
// `src/proxy.ts` gates unauthenticated access through `isPublicApiPath()` so the
// public surface is enumerated in exactly one place: sign-in (`/api/auth`),
// GitHub webhooks (signature-verified in the handler) and the health probe. To
// open a new public API prefix, add it here — do not re-introduce an inline
// array in proxy.ts.
//
// The same-origin rule in the proxy refuses a state-changing request whose
// Origin is not the instance origin. `isOriginCheckExempt()` names the paths it
// skips: the GitHub webhook (a server call with a signature, no browser) and
// the Auth.js actions, which check their own CSRF token. App routes under
// `/api/auth` (register, connected accounts) are not exempt. To exempt a new
// path, add its prefix here, with a reason the route is safe from another
// origin.
export const PUBLIC_API_PREFIXES = [
  "/api/auth",
  "/api/webhooks",
  "/api/health",
] as const;

export const ORIGIN_CHECK_EXEMPT_PREFIXES = [
  "/api/webhooks",
  "/api/auth/signin",
  "/api/auth/signout",
  "/api/auth/callback",
  "/api/auth/session",
] as const;

// Segment-aware: `/api/health` matches `/api/health`, `/api/health?ready=1`
// and `/api/health/sub`, but NOT `/api/healthcheck`. A prefix only matches
// when the path is exactly the prefix or continues with a `/` or `?` boundary.
// The proxy uses the same rule for the public pages and the rate limits.
export function matchesPathPrefix(
  pathname: string,
  prefixes: readonly string[]
): boolean {
  return prefixes.some(
    (prefix) =>
      pathname === prefix ||
      pathname.startsWith(`${prefix}/`) ||
      pathname.startsWith(`${prefix}?`)
  );
}

/**
 * Returns true when `pathname` belongs to a public (unauthenticated) API prefix.
 */
export function isPublicApiPath(pathname: string): boolean {
  return matchesPathPrefix(pathname, PUBLIC_API_PREFIXES);
}

/**
 * Returns true when the same-origin rule skips `pathname`.
 */
export function isOriginCheckExempt(pathname: string): boolean {
  return matchesPathPrefix(pathname, ORIGIN_CHECK_EXEMPT_PREFIXES);
}

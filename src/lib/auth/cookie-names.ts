// Auth.js cookie names for this instance, derived from its public URL.
//
// Pure and edge-safe (no env read, no Node API): `auth.config.ts` names the
// cookies with it, and `src/proxy.ts` reads the session cookie with it, so the
// two can never disagree on the name.
//
// On https every cookie that carries authority has the `__Host-` prefix: the
// session token, the callback URL, the CSRF token, the OAuth check cookies
// (PKCE code verifier, state, nonce) and the GitHub App manifest state. The
// OAuth check cookies matter because the GitHub callback links a new GitHub
// identity to the signed-in user: the verifier proves this browser started the
// flow. Auth.js would give them `__Secure-`. The browser takes a `__Host-`
// cookie only from this exact host, with Secure, with `Path=/` and without a
// Domain attribute, so another host on the same domain cannot set or replace
// it. It could set a `__Secure-` cookie.
// A new cookie that carries authority gets its name here and uses `Path=/`.
//
// On http the names have no prefix. The prefix requires the Secure attribute,
// so `secure` is returned alongside the names and the config must pin
// `useSecureCookies` to it — otherwise Auth.js derives Secure from the request
// URL and, behind a TLS-terminating proxy that forwards plain http, would set
// a `__Host-` cookie the browser rejects.
const COOKIE_BASE = "vibeaudit";

export function sessionCookieNames(appUrl: string | undefined): {
  sessionToken: string;
  csrfToken: string;
  callbackUrl: string;
  manifestState: string;
  pkceCodeVerifier: string;
  state: string;
  nonce: string;
  secure: boolean;
} {
  // URL schemes are case-insensitive; match only the leading scheme.
  const secure = /^https:\/\//i.test(appUrl ?? "");
  const hostPrefix = secure ? "__Host-" : "";

  return {
    sessionToken: `${hostPrefix}${COOKIE_BASE}.session-token`,
    csrfToken: `${hostPrefix}${COOKIE_BASE}.csrf-token`,
    callbackUrl: `${hostPrefix}${COOKIE_BASE}.callback-url`,
    manifestState: `${hostPrefix}${COOKIE_BASE}.github-app-state`,
    pkceCodeVerifier: `${hostPrefix}${COOKIE_BASE}.pkce.code_verifier`,
    state: `${hostPrefix}${COOKIE_BASE}.state`,
    nonce: `${hostPrefix}${COOKIE_BASE}.nonce`,
    secure,
  };
}

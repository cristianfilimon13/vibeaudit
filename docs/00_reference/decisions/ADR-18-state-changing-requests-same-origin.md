# ADR-18 — State-changing requests must come from the instance origin

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

The API authenticates with a session cookie. The only defense against a cross-site request was `SameSite=Lax` on that cookie. No code read `Origin` or `Sec-Fetch-Site`, and the JSON body parser accepted any `Content-Type` that contained `application/json`. Only the app's own pages call the API, from the same origin (ADR-06). The app has about 40 route files with a mutating handler. A check inside each handler leaves the next new route open.

## Decision

- The request proxy (`src/proxy.ts`) refuses a request with a method other than GET, HEAD or OPTIONS in two cases: `Sec-Fetch-Site` is present and is not `same-origin` or `none`, or `Origin` is present and is not the instance origin.
- The instance origin comes from `AUTH_URL`, else `NEXT_PUBLIC_APP_URL`. This is the source that the session cookie names use. The check does not compare with the `Host` header.
- A request with neither header passes. It is not a browser request.
- The rule applies to every path, not only to `/api`. The exceptions are an explicit list: `/api/webhooks` (HMAC signature) and the Auth.js actions `/api/auth/signin`, `/api/auth/signout`, `/api/auth/callback` and `/api/auth/session` (Auth.js has its own CSRF token). The app's own routes below `/api/auth` get the check.
- A refusal is a 403 with `{ "error": "ORIGIN_MISMATCH" }`. Below `/api/` it also writes one log line with the origin received and the origin expected.
- A JSON body is accepted only when the MIME type of `Content-Type` is exactly `application/json`.

## Consequences

- A new route gets the check with no code. A new exception is a visible change in one list.
- A wrong `AUTH_URL`, or a second hostname for the same instance, makes every action fail with 403. The log line names both origins. The instance owner chose this over a silent pass: a comparison with `Host` hides the wrong setting.
- The instance has one public origin. Two hostnames for one instance need a new decision with an origin list.
- Non-browser clients (curl, test fixtures, GitHub webhooks) see no change.
- A browser that sends neither header has only `SameSite=Lax`, as before.
- A sign-in provider that returns with a cross-site form POST works, because the Auth.js callback path is an exception.

## Detail

The code: `proxy()` in `src/proxy.ts`, and the exception list next to `PUBLIC_API_PREFIXES` in `src/lib/public-surfaces.ts`. Related: ADR-06.

# ADR-05 — Cookies use the __Host- prefix on https

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

`sessionCookieNames()` names the Auth.js cookies. On an https instance, the session-token and callback-url cookies had the `__Secure-` prefix, and the CSRF cookie had `__Host-`. A browser accepts a `__Host-` cookie only from the exact host, with `Secure`, with `Path=/` and without a `Domain` attribute. Any host under the same registrable domain can set a `__Secure-` cookie. A self-hosted instance often shares its domain with other apps.

## Decision

- On an https instance, every cookie that carries authority uses the `__Host-` prefix: the session token, the callback URL, the CSRF token, the OAuth check cookies of a GitHub sign-in (PKCE code verifier, state, nonce) and the state cookie of the GitHub App manifest flow. The manifest state cookie moves to `Path=/`. The OAuth check cookies matter because the GitHub callback links a new GitHub identity to the signed-in user, and the PKCE verifier proves that this browser started the flow.
- On an http instance the names have no prefix, as before.
- `sessionCookieNames()` stays the only source of the names. The proxy reads the names from it.
- The `vibeaudit.last-signin-provider` cookie is a display hint. It carries no authority and keeps its name.

## Consequences

- Another host on the same domain cannot set or replace these cookies.
- At the upgrade, each browser on an https instance signs in one time again: the app no longer reads the old `__Secure-` session cookie. A GitHub sign-in started before the upgrade fails one time, on http too: its check cookies had the default Auth.js names (`authjs.*`). On https, a GitHub App manifest flow started before the upgrade fails with `STATE_MISMATCH`. GitHub may have created the App already; the owner deletes it on GitHub and starts the setup again.
- These cookies cannot have a `Domain` attribute, so one sign-in cannot cover more than one host. The app has one origin, and no feature needs more.
- A new cookie that carries authority must get its name from `sessionCookieNames()` and use `Path=/`.

## Detail

The code: `src/lib/auth/cookie-names.ts`. The names are listed in `CLAUDE.md`, section "Session cookies".

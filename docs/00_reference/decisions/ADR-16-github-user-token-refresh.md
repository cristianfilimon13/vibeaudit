# ADR-16 — The GitHub user token is refreshed automatically under a Postgres lock

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

ADR-15 calls GitHub with the user-to-server token of the project owner (`Account.access_token`, from the sign-in with the client id of the GitHub App). When the App has "Expire user authorization tokens" on, that token lives 8 hours. The refresh token lives 6 months, and GitHub rotates it at every use. The app kept the access token only: the encrypting adapter (`linkAccount`) and `createUserWithBootstrap` set `refresh_token` to null. Auth.js never updates an existing `Account` on a repeat sign-in. Without a refresh, every audit after 8 hours would ask the user to reconnect.

## Decision

- `Account.refresh_token` keeps the GitHub refresh token, encrypted with `encryptOAuthToken`, in the same format as `access_token`. This reverses the rule "refresh tokens are never kept". `id_token` stays null.
- The app writes the tokens at `linkAccount`, at `createUserWithBootstrap`, and at every GitHub sign-in of a linked account, through the Auth.js `events.signIn` event.
- The app uses the stored access token while `expires_at` is null or more than 5 minutes away. Otherwise it refreshes the token.
- One refresh at a time per `Account`: a Postgres advisory transaction lock with its own namespace. Inside the lock the code reads the row again. When another process has already refreshed, it uses the new token. Otherwise it calls GitHub and writes the access token, the refresh token and `expires_at` in the same transaction.
- Redis does not hold this lock. The Redis lock of `getInstallationToken` goes on without a lock when Redis is down. With a rotated refresh token, two parallel refreshes lose the token.
- `bad_refresh_token`, or an expired access token without a refresh token → `refresh_token = null` and `github_reauth_required`. The user reconnects with `signIn("github")`.
- A 401 on a token that has not expired (revoked on GitHub) → one refresh. Another 401 → `github_reauth_required`.

## Consequences

- A user reconnects at most once every 6 months, or after they revoke the App on GitHub.
- A database dump holds encrypted refresh tokens. To use one, an attacker also needs `AUTH_SECRET` and `GITHUB_APP_CLIENT_SECRET`. With both, they can mint user-to-server tokens, limited to the App permissions, for up to 6 months.
- A refresh holds one Postgres connection and one open transaction for one GitHub call (15 s timeout at most).
- An App with token expiry off gives no refresh token. The token works until it is revoked.
- Tokens stored before this change have no refresh token. Each user reconnects once, after the first expiry.
- The tests that pin "the refresh token is not kept" change on purpose.

## Detail

The code: `src/lib/auth/encrypting-adapter.ts`, `createUserWithBootstrap` in `src/lib/auth/bootstrap-user.ts`, `events.signIn` in `src/lib/auth.ts`, and `src/lib/crypto/oauth-token-encryption.ts`. The lock patterns: `BOOTSTRAP_LOCK_KEY` in `src/lib/auth/bootstrap-user.ts` and `AUDIT_RUN_LOCK_NAMESPACE` in `src/lib/queue/run-lock.ts`. The check that uses the token: ADR-15.

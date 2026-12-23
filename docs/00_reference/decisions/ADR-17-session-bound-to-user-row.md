# ADR-17 — A JWT session is bound to the user row: session version and 5-minute revalidation

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

Sessions are JWTs in a cookie, valid for 30 days. Every read of the Auth.js session route signs a new cookie for 30 more days. The token kept `role` and `isSuperAdmin` from sign-in, so a demoted user kept the rights for as long as the cookie lived. A new password did not close the old sessions. A stolen cookie renewed itself with no end. Database sessions are out of scope: the instance owner keeps JWT sessions. Two limits of Auth.js shape the design: `auth()` cannot write the cookie outside the session route, and a client can call that route with `trigger: "update"`.

## Decision

- `User.sessionVersion` (integer, default 0) is the revocation counter of a user.
- The token holds `sessionVersion` and `claimsCheckedAt`. Only sign-in writes `sessionVersion`.
- When `claimsCheckedAt` is older than `SESSION_REVALIDATE_MS` (5 minutes), the `jwt` callback reads `role`, `isSuperAdmin` and `sessionVersion` from the row. No row, or another version: the session closes. Otherwise the token takes `role` and `isSuperAdmin` from the row.
- A token without `sessionVersion` is closed. Each user signs in once after the upgrade.
- A read never adopts the version of the row. `trigger: "update"` is an ordinary read, and the client payload never enters the token.
- Each change of a credential increments the version in the same write: a password set from the CLI, a removed password, an unlinked OAuth account. A change of `role` or `isSuperAdmin` does not increment it.
- An unlink from the app closes every session of the user, the current one included. The client signs out immediately after the response.
- A database error during the read keeps the session and removes the admin rights for that read.

## Consequences

- A removed right is gone in at most 5 minutes. A changed credential closes every older session in at most 5 minutes, not at once.
- The upgrade invalidates every cookie issued before it, also the cookies that an earlier Sentry event carried (ADR-19).
- While the cookie holds an old check time, each `auth()` call makes one primary-key read on `users`. The Auth.js session route writes the new check time. The app adds no cache and no refetch interval: a cache is a second source of truth for rights.
- A new path that changes a credential must increment the version. A source-scan test fails when code writes `User.password` on an existing user, or deletes an `Account`, outside the one function that does both.
- A user who unlinks a sign-in method signs in again on every device. To keep the current session, a read would have to adopt the new version, and a stolen cookie could do the same.
- A database outage does not sign users out. It removes admin rights until the next successful read.
- An instant revocation needs a database read on every request, or database sessions. That is a new decision that supersedes this one.

## Detail

The code: the `jwt` callback in `src/lib/auth.ts`, `disconnectAccount` in `src/lib/auth/connected-accounts.ts` and `scripts/set-password.ts`.

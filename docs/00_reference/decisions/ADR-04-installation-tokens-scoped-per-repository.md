# ADR-04 — Installation tokens are scoped to the call (one repository, or the installation's metadata), read-only, and encrypted in the cache

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

By default, a GitHub App installation token covers every repository of the installation, with every permission of the App. The app kept one such token per installation in Redis for 50 minutes, as plain text. A clone or a fetch needs read access to one repository. Every other credential the app stores (personal access tokens, API keys, OAuth tokens) is encrypted at rest.

## Decision

- Each token request names the smallest pair (repository, permission) that the call needs:
  - clone, fetch, ls-remote, the branch list of a repository and the access check of a project: that repository id, `contents: read`;
  - a call on the whole installation: no repository filter, `metadata: read`.
- The cache holds one token per scope: one per repository of the installation, and one for the whole installation. The key includes a generation counter per installation. To invalidate, the app increments the counter. The old keys expire on their TTL.
- The cached value is encrypted with AES-256-GCM. The key comes from `AUTH_SECRET` through HKDF, with its own salt and info, as for the instance secrets. A value that does not decrypt counts as a cache miss.

## Consequences

- A repository token that leaves the process gives read access to the code of one repository, for one hour at most. An installation token gives read access to the metadata of every repository of the installation (name, id, size, visibility), never to their code, for one hour at most.
- The app asks GitHub for more tokens: one per repository per 50 minutes, not one per installation.
- A change of `AUTH_SECRET` makes every cached token unreadable. The app then asks for new tokens.
- When a repository leaves the installation, GitHub refuses the token request for it, and the project reads as disconnected.
- No call gets the default full token. A feature that needs a new permission must add an explicit pair to this rule.
- Invalidation needs no `SCAN` on the Redis instance that BullMQ shares.

## Detail

The code: `src/lib/github/app-client.ts` (token request and cache) and `getCredentialForProject` in `src/lib/github/credentials.ts`. The cipher construction: `src/lib/crypto/instance-secret-encryption.ts`.

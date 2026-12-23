# ADR-14 — A GitHub App installation has one fixed owner, claimed with proof

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

A `GithubInstallation` row gives its projects a token for every repository of the installation. Three paths wrote `GithubInstallation.userId`: the setup callback, the sync (the upsert update in `reconcileInstallationsForUser`) and the `installation.created` webhook. The callback checked the installation with the App JWT (`GET /app/installations/{id}`). That proves the installation exists, not that the caller can see it. The last writer won. A second user of the instance could move an installation to their account, and a project of one user could run on the installation of another user (security findings C2, C3 and lead N4).

## Decision

- `GithubInstallation.userId` is written once, when the row is created. No update path writes it: not the sync, not the callback, not a webhook.
- A user claims an installation only with proof: the installation id is in `GET /user/installations`, called with the user-to-server token of that user. The callback and the sync are the only two claim paths.
- The `installation.created` webhook carries no user proof. It does not create or claim a row.
- A row that another user owns stays with its owner. The callback answers `installation_owned`. The sync skips the row and reports `skippedOwnedByOther`. A soft-deleted row also stays with its owner.
- A project uses an installation only when `project.userId === installation.userId`. Otherwise `getCredentialForProject` returns `disconnected` with the reason `installation_not_owned`.
- The webhook handlers (`deleted`, `installation_repositories.removed`) disconnect only the projects of the owner.
- The upgrade migration disconnects the projects that already run on the installation of another user (`Project.disconnectReason = INSTALLATION_NOT_OWNED`).

## Consequences

- Two users of one instance cannot share one installation. The second user works with a PAT or with an installation of their own.
- The app never moves an installation to a new owner. A change of owner needs a new installation on GitHub (a new installation id), or an operator edit in Prisma Studio.
- The race between the webhook and the callback disappears: only one path creates the row.
- The repository list on the row is the view of the owner (the user-to-server list), not the list of the whole installation.
- Projects of other users that ran on a shared installation stop at upgrade. The banner explains the reason, and "Change source" moves them to a PAT or to their own installation.

## Detail

The code: `reconcileInstallationsForUser` in `src/lib/github/installation-sync.ts`, the setup callback in `src/app/api/integrations/github/callback/route.ts`, the installation handlers in `src/lib/github/webhook-handlers.ts`, and `getCredentialForProject` in `src/lib/github/credentials.ts`. The live repository check that relies on this owner: ADR-15.

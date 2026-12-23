# ADR-15 — Access to a GitHub App repo is checked live with the user token

- **Status:** Accepted
- **Date:** 2026-12-05 (revised 2026-12-06)

## Context

An installation token can read every repository of the installation, also the ones the app user cannot see on GitHub (for example an organization installation with repositories the user has no access to). The app accepted a repository when its id was in the cached repository list of the installation, and it trusted the `githubRepoId` that the client sent. A user could point a project at a repository they cannot read, or at a repo path whose id differs from the stored id (security finding C2). GitHub access also changes outside the app: a user leaves an organization, a repository leaves the installation, another repository takes over a path.

## Decision

- One access check, the same function in every place that reads repository code for a user: project create, "Change source", the launch routes through `resolveLaunchGate` (runs, audit-one, generate-one), rescan and the manual clone.
- The steps, in order:
  1. The project and its installation, from the database. No GitHub call.
     - `disconnectedAt` is set → `source_disconnected`, with `reason` = the stored `disconnectReason`. A null reason reads as `INSTALLATION_REMOVED`.
     - The installation is missing or soft-deleted → `source_disconnected`, reason `INSTALLATION_REMOVED`.
     - The installation belongs to another user (ADR-14) → `installation_not_owned`. This rule comes before the suspension rule, as in `getCredentialForProject`: the project owner cannot unsuspend the installation of another user. Both paths give the same code for the same project.
     - The installation is suspended → `installation_suspended`.
     - `githubRepoId` is null → `github_repo_changed`: no repository at the path can match it.

     At create and at "Change source", step 1 checks the candidate instead: the installation row with that id, owned by the user, not soft-deleted. No such row → `installation_not_owned`. A suspended row → `installation_suspended`. The disconnect of the old source does not count, so "Change source" can repair a disconnected project.
  2. The owner has a valid user-to-server token (ADR-16). No linked account → `github_not_linked`. A failed refresh → `github_reauth_required`.
  3. `GET /repos/{owner}/{repo}` with the user token, on the path in `repoPath`. A path that does not parse as a GitHub repository → `github_access_lost`. A 404, or a 403 without a rate-limit sign → `github_access_lost`. An `id` that differs from the expected id → `github_repo_changed`. At create, without an expected id, this `id` becomes `githubRepoId`.
     - A public repository (`private: false`) is readable for every user, so step 3 also reads `GET /user/installations/{installation_id}/repositories` with the same user token, 100 per page, until it finds the `id`. The list ends without the `id` → `github_access_lost`. The cached list of the installation does not count here.
  4. The same `GET` with an installation token, and the same `id`. Until ADR-04 ships, the call runs on `withInstallationAuth` as it is today: a token for the whole installation, and one re-mint plus one retry on a 401. Under ADR-04 the token is the clone pair: that repository id, `contents: read`. No new pair goes into ADR-04. A 404, a 403, a second 401 or an `id` that differs → `github_access_lost`.
  5. A timeout, a transport failure, a 5xx or a rate limit (403 or 429 with `x-ratelimit-remaining: 0` or `retry-after`) at any step → 503 `github_unavailable`. A `GithubUnavailableError` from a token refresh or from the token lock gives the same answer. The check fails closed. An error that is not a GitHub failure (a database error, a bug) is not a 503: it reaches the route as an error.
- For a private repository, steps 3 and 4 together mean "the repository is in the list that the GitHub account of the user sees in the installation", with two requests instead of a paginated list. A public repository needs the paginated list as well.
- A refusal is 409 with the body `{ error: <code> }`; `source_disconnected` adds `reason`. `github_unavailable` is 503 with `{ error: "github_unavailable" }`.
- The app does not store the result. A lost access refuses the action (409) and sets no `disconnectedAt`. The next action checks again.
- Phases without a user (the watchdog, the workers, the auto-start after create) do not run the check. The clone worker compares the repository id from GitHub with `githubRepoId` and fails the run with `github_repo_changed`.
- The cached repository list serves the picker only. It never decides acceptance.

## Consequences

- Each action on a GitHub App project costs two more GitHub requests, plus at most one token refresh per user every ~8 hours. A public repository adds one request per 100 repositories of the installation, until the check finds it.
- A GitHub outage blocks launches on GitHub App projects. The clone would fail anyway.
- A user who loses access gets a clear refusal, and the project works again by itself when access returns. There is no stuck state and no reconnect logic.
- A renamed repository keeps its id, so the check passes. A new repository on the old path has another id and is refused.
- A loss of access during a running audit does not stop that run. The next launch sees it.
- A new place that reads repository code for a user must call the check. Launch rules go through `resolveLaunchGate`.

## Detail

The check: `src/lib/github/repo-access.ts`. `checkProjectGithubAccess` checks an existing project, `checkCandidateGithubAccess` checks a new source at create and at "Change source", and `githubAccessErrorResponse` builds the 409 or 503 answer. The user token calls: `withGithubUserOctokit` in `src/lib/github/user-token.ts`. The installation calls: `withInstallationAuth` in `src/lib/github/app-client.ts`. The failure classes: `classifyGithubFailure` and `GithubUnavailableError` in `src/lib/github/fetch-deadline.ts`. The launch rules: `resolveLaunchGate` in `src/lib/audit/launch-gate.ts`. The id compare in the clone worker: `getRepoSizeKb` in `src/lib/github/repo-manager.ts`. The token scoping: ADR-04. The owner rule: ADR-14. The user token: ADR-16.

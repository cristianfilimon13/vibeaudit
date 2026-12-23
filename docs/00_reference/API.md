# API Reference

This document describes the current caller-facing API contract. Route handlers remain the source of truth; schema files under `src/lib/schemas/` are normative for request validation.

## Versioning

VibeAudit's API is internal and unversioned. There is no `/api/v1` namespace and breaking changes may ship without notice.

## Authentication

Protected routes require a valid NextAuth session cookie. Missing or invalid session returns:

```json
{ "error": "Unauthorized" }
```

Admin authorization is separate from authentication. Current admin routes return `403` via `forbidden()` when the user is authenticated but lacks `role === "ADMIN"` or `isSuperAdmin`.

Public unauthenticated prefixes are listed in `PUBLIC_API_PREFIXES` (`src/lib/public-surfaces.ts`): `/api/auth`, `/api/webhooks` and `/api/health`.

## Content Type

Mutating routes that call `parseBody()` require `Content-Type: application/json`.

| Condition | Status | Body |
|---|---:|---|
| Missing content type, or its MIME essence (the text before the first `;`, trimmed, in lower case) is not exactly `application/json` | 400 | `{ "error": "Content-Type must be application/json" }` |
| Invalid JSON | 400 | `{ "error": "Invalid JSON body" }` |

`application/json`, `application/json; charset=utf-8` and `Application/JSON` pass. `text/plain; a=application/json`, `application/json-patch+json` and `application/jsonx` get the 400: a type that only contains `application/json` is not JSON. The check is `isJsonContentType()` in `src/lib/api/helpers.ts`.

Two routes read the body with `request.text()` instead of `parseBody()`:

- `POST /api/webhooks/github` checks the GitHub signature over the raw body.
- `POST /api/runs/[id]/rescan` takes an optional body. An empty body needs no `Content-Type`. A body must pass `isJsonContentType()`, else the same 400. A body that is not valid JSON, or does not match the request schema, gets `{ "error": "Invalid request body" }`.

Every other route that reads a body in its own code reads it through `parseBody()`. `tests/unit/no-direct-body-read.test.ts` guards that. The Auth.js catch-all (`/api/auth/[...nextauth]`) is outside the rule: Auth.js reads its own form bodies (sign-in, callback, sign-out).

## Origin check

The proxy (`src/proxy.ts`) checks every request whose method is not GET, HEAD or OPTIONS, on every API route and page. It runs after the rate limits and before the session check. A browser request from another origin never reaches the route handler, with a session cookie or without one.

| Request | Result |
|---|---|
| `Sec-Fetch-Site` is present and is not `same-origin` or `none` | 403 |
| `Origin: null` | 403 |
| `Origin` is not a URL | 403 |
| `Origin` is present, but `AUTH_URL` (else `NEXT_PUBLIC_APP_URL`) is not a URL | 403 |
| `Origin` is not the instance origin | 403 |
| `Origin` is the instance origin | passes |
| Neither `Origin` nor `Sec-Fetch-Site` (curl, a script) | passes |

The comparison uses `URL.origin` on both sides: scheme, host and port. Capitals in the host and a default port (`:443`, `:80`) do not count. `http://127.0.0.1:3135` is not `http://localhost:3135`.

Exempt paths (`ORIGIN_CHECK_EXEMPT_PREFIXES` in `src/lib/public-surfaces.ts`):

- `/api/webhooks`: GitHub signs each delivery, and no browser sends it.
- `/api/auth/signin`, `/api/auth/signout`, `/api/auth/callback`, `/api/auth/session`: the Auth.js actions, which check their own CSRF token.

Every other route is checked, `/api/auth/register` and `/api/auth/connected-accounts/*` included.

The refusal:

| Status | Body |
|---:|---|
| 403 | `{ "error": "ORIGIN_MISMATCH" }` |

The response carries `x-request-id`. The body never names the expected origin; the server log line `origin_check_failed` does (`expectedOrigin`), next to the `origin` the browser sent.

## Response Envelopes

Three response shapes exist today:

1. Bare success data: `success(data)` returns exactly `data`.
2. Standard errors: `{ "error": "message", "errors": ... }`; `errors` is optional and usually contains flattened Zod errors.
3. Cap errors: `{ "error": "Project cap exceeded", "code": "CAP_EXCEEDED", "details": { ... } }`.

Clients must handle bare objects and route-specific list envelopes.

## Validation Errors

Zod validation generally returns status `400` with:

```json
{
  "error": "Validation failed",
  "errors": {
    "fieldErrors": {
      "branch": ["Branch contains invalid characters"]
    }
  }
}
```

Normative schemas live in `src/lib/schemas/`:

- `accepted-risk.ts`, `audit-export.ts`, `audit-run.ts`
- `coverage.ts`, `email-settings.ts`, `finding-query.ts`, `finding.ts`
- `fs-browse.ts`, `notification-prefs.ts`, `project-cap.ts`, `project-config.ts`
- `project.ts`, `prompt-config.ts`
- `repo-detect.ts`, `user.ts`

## Scoping and Soft Deletes

Protected resource endpoints scope data to `session.user.id`. Inaccessible resources, resources owned by another user, and soft-deleted resources intentionally collapse to `404` where possible. Lists exclude `deletedAt != null` rows.

This means callers should treat `404` as "not available to this session", not proof that an ID never existed.

## Rate Limiting

`src/proxy.ts` applies IP-based limits before route handlers:

| Prefix | Limit |
|---|---:|
| `/api/auth/register` | 20 requests / 15 min / IP |
| `/api/auth` | 200 requests / 15 min / IP |
| `/api/health` | 600 requests / min / IP |
| `/api/` | 100 requests / min / IP |

Some authenticated routes add a per-user limit through `enforceUserRateLimit` (`src/lib/api/rate-limit-user.ts`):

| Route | Env var (requests / min / user) |
|---|---|
| `POST /api/projects/{id}/runs`, `POST /api/projects/{id}/audit-one` | `RATE_LIMIT_AUDIT_TRIGGER_PER_MIN` |
| `POST /api/runs/{id}/rescan` | `RATE_LIMIT_RECHECK_PER_MIN` |
| `POST /api/projects/{id}/detect-phases` | `RATE_LIMIT_RECHECK_PER_MIN` (its own bucket) |
| `POST /api/projects/{id}/clone`, `PATCH /api/projects/{id}/source`, `POST /api/projects/{id}/graph/retry` | `RATE_LIMIT_CLONE_PER_MIN` (one shared limit) |
| `PUT /api/user/anthropic-key`, `POST /api/user/anthropic-key` (key test), `GET /api/user/github-token` (the check at GitHub; over the limit it answers `checked: false`, not 429), `PUT /api/user/github-token` (`DELETE` has no per-user limit) | `RATE_LIMIT_CREDENTIAL_PER_MIN` |

Sign-in also has a limit per account, independent of the IP: 10 attempts per email in 15 min (`src/lib/auth/login-attempts.ts`, checked in `authorize()` before the password). A valid sign-in clears the count, so only failed attempts add up. The 11th attempt fails with `too_many_attempts`, even with the right password. Every limit fails open when Redis does not answer within 500 ms.

Rate limit response:

```json
{
  "error": "Too many requests",
  "retryAfterMs": 1000
}
```

Header: `Retry-After: <seconds>`.

## Cap Enforcement

`POST /api/projects/{id}/runs`, `POST /api/runs/{id}/rescan` and `POST /api/projects/{id}/detect-phases` return `402 Payment Required` when managed-key spend would exceed the project cap. The re-check and the detection check the cap before the first model call.

```json
{
  "error": "Project cap exceeded",
  "code": "CAP_EXCEEDED",
  "details": {
    "currentSpend": 8.16,
    "effectiveCap": 10,
    "projectedCost": 1.84,
    "projected": 10,
    "cycleEnd": "2026-07-01T00:00:00.000Z"
  }
}
```

Current behavior: `402` is non-standard but intentionally documented. The cap applies only to runs on the instance key (`claude_api`/`claude_sdk` without BYOK, and `openrouter`). CLI engines and BYOK runs are never capped.

## Run Lifecycle and Polling

Full run-state recovery details live in `docs/00_reference/RUN-LIFECYCLE.md`.

Status values:

```text
PREPARING_CLONE
PREPARING_INDEX
PREPARING_PROMPTS
PENDING
RUNNING
PARSING
REFINING
RECONCILING
COMPLETED
FAILED
CANCELED
PREPARING_CHECKLIST
AWAITING_CHECKLIST_APPROVAL
```

`PREPARING_CHECKLIST` and `AWAITING_CHECKLIST_APPROVAL` belong to the compiled-checklist mode (see `ARCHITECTURE.md` → "Checklist Engine").

Recommended polling endpoint: `GET /api/runs/{id}/status`. It is lightweight and returns:

```json
{
  "id": "run_123",
  "status": "RUNNING",
  "retryCount": 0,
  "overallGrade": null,
  "errorMessage": null,
  "startedAt": "2026-06-23T10:00:00.000Z",
  "completedAt": null,
  "_count": { "results": 8 },
  "coverage": {
    "basis": "plan",
    "planned": 16,
    "evaluated": 8,
    "notEvaluated": [],
    "complete": false
  }
}
```

`coverage` says how much of the run was audited. `planned` counts the domains of the run and `evaluated` the ones with a valid result. `notEvaluated` lists the others as `{ "domain", "outcome" }`, where `outcome` is `FAILED` (the audit of the domain did not finish) or `MISSING` (no result). A domain with no result is `MISSING` only after the run ended. `basis` is `rows` on a run with no stored plan: its domains are those of its results. `overallGrade` is `null` when `complete` is `false`.

Use `GET /api/runs/{id}` for full run detail pages. It returns results, `coverage`, severity/source counts, live grade, static analyzer summaries, `costSummary`, and admin-only `costBreakdown` when `includeRaw=1` and the caller is super-admin.

Each result includes a boolean `domainFailed`. Use it to identify domains that need another audit. A failed domain has `grade` and `score` `null`, also when it has static findings, and `failureReason` holds the public reason when one is stored. A domain with no result is only in `coverage.notEvaluated`.

UI currently polls run detail at a 5s interval where it needs live results; API clients should prefer status polling unless they need the full report payload.

## Projects and Runs

Cloning, changing the source and retrying graph indexing require exclusive access to the project's working copy. When another operation holds the copy, these routes return `409` with `error: "audit_in_progress"`. Starting a run can return the same conflict while acquiring the copy. An existing active run still has the `200` response described below.

### `GET /api/projects/{id}/runs`

Protected. Returns cursor-paginated runs for a user-owned project.

Optional `status` query parameter: one `AuditRunStatus` value, for example `?status=COMPLETED`. It filters the runs before pagination. Any other value returns `400 Invalid status filter`. The compare picker uses `?status=COMPLETED&limit=20`.

```json
{
  "data": [
    {
      "id": "run_123",
      "slug": "2026-06-23-1",
      "runNumber": 14,
      "status": "COMPLETED",
      "engine": "claude_cli",
      "overallGrade": "B",
      "score": 85,
      "findingCount": 12,
      "coverage": { "basis": "plan", "planned": 16, "evaluated": 16, "notEvaluated": [], "complete": true },
      "triggeredBy": "manual",
      "branch": "fix/auth",
      "headSha": "0123456789abcdef0123456789abcdef01234567",
      "offMain": true,
      "createdAt": "2026-06-23T10:00:00.000Z",
      "completedAt": "2026-06-23T10:21:00.000Z",
      "_count": { "results": 16 }
    }
  ],
  "nextCursor": null,
  "hasMore": false
}
```

`overallGrade`, `score`, `findingCount` and `coverage` are the current values of a `COMPLETED` run, and `null` on every other run. A partial run (`coverage.complete` is `false`) has `overallGrade` and `score` `null`; it keeps `findingCount` and `coverage`.

`branch` and `headSha` are the code the run audited. They are `null` until the run has read its source; a run launched with a `branch` has it from the launch. On a plain folder `headSha` stays `null`. `offMain` is `true` on a run whose branch was not the main branch of the project at launch. Such a run does not count in the grade, the counts and the trend of the project.

### `GET /api/projects/{id}/branches`

Protected. Returns the branches of a user-owned project, for the branch picker of **Run audit**. It returns names only, never a credential.

```json
{
  "branches": ["main", "fix/auth", "fix/ui"],
  "mainBranch": "main",
  "currentBranch": "fix/auth"
}
```

- `branches` has the main branch first, then `currentBranch`, then the others. It has only names that `POST /api/projects/{id}/runs` accepts. It is empty for a plain folder, which has no branches.
- `currentBranch` is the branch checked out in a filesystem git source. It is `null` for a GitHub project and for a plain folder.

A source that cannot be read returns `{ "error", "code" }` with a fixed message. The text of git or GitHub stays in the server log.

| Status | `code` |
|---:|---|
| 400 | `github_token_missing`, `invalid_filesystem_repo_path` |
| 403 | `filesystem_disabled` |
| 409 | `source_disconnected`, `installation_suspended` |
| 503 | `branch_list_failed` |

### `GET /api/projects/{id}/runs/estimate`

Protected. Returns the pre-run estimate that the Run audit button shows. Query parameters: `comparative`, `engine`, `model` and `branch`, all optional. With `comparative=true`, the estimate includes the re-check of the latest completed run on `branch`, or on the main branch without it. An invalid branch name returns `400`. The route does not check that the branch exists; the launch does.

### `GET /api/audit/estimate-default`

Protected. Returns the estimate that the new-project wizard shows before the project exists. Query parameters: `engine`, `engineModel` and `useByok`, all optional. `engineModel` is required with `engine=openrouter` and must be a model from the curated list; an invalid pair returns `400`. `useByok` is `true` or `false` (default `false`; any other value returns `400`). With `useByok=true` the estimate is for a project on the user's own key, so it resolves the engine without the instance Anthropic key: a deployment with no instance Anthropic key still returns an estimate instead of `400`. Only a super-admin's `engine` and `engineModel` are used, the same rule as the auto-start of `POST /api/projects`. The estimate prices the engine and the model resolved for the user: for any other user, the deployment's engine, and on OpenRouter the default model of the curated list.

### `POST /api/projects/{id}/runs`

Protected. Creates a run or returns the existing active run for that project.

Request:

```json
{
  "triggeredBy": "manual",
  "comparative": true,
  "branch": "main",
  "engine": "claude_cli"
}
```

Notes:

- `comparative` is opt-in. When `true`, the run links the latest completed run of the same branch. Without one, the run is standalone. A plain folder has no branches: any completed run counts.
- `branch` is the branch to audit, on a GitHub project and on a filesystem git source. It must pass `BRANCH_SAFE_REGEX`. Without it, the run reads the main branch. A plain folder ignores it.
- The route checks `branch` on the source before it creates the run. A branch that does not exist returns `400` with `code` `branch_not_found`. A source that cannot be read returns the codes of `GET /api/projects/{id}/branches`. Neither creates a run.
- A `branch` that is not the main branch makes the run `offMain`.
- On a `github_app` project the route first runs the GitHub access check. Refusals: `409` with `github_not_linked`, `github_reauth_required`, `github_access_lost`, `github_repo_changed` or `source_disconnected` (with `reason`), and `503` with `github_unavailable`. `POST /api/projects/{id}/audit-one`, `POST /api/projects/{id}/prompt-configs/generate-one`, `POST /api/runs/{id}/rescan` and `POST /api/projects/{id}/clone` run the same check.
- `engine` is honored only for super-admins. Normal users use the configured deployment engine.
- If a run is already active, response is `200` with `{ "existing": true, "id", "slug", "status" }`.
- If a new run is created, response is `201` with the new `AuditRun`.
- If a single-domain re-audit is in progress, response is `409`.

## Finding Status Lifecycle

Allowed user-facing status path:

```text
OPEN -> RESOLVED -> FIXED
```

`FIXED` is locked terminal. `PATCH /api/findings/{id}` returns `400` for a fixed finding:

```json
{ "error": "Fixed findings are locked" }
```

`ACCEPTED_RISK` is also accepted by the update schema, but it must include `acceptedRiskId`. The route verifies the accepted-risk row belongs to the same project.

Request:

```json
{
  "status": "ACCEPTED_RISK",
  "acceptedRiskId": "ar_123"
}
```

Failure when missing/cross-project:

```json
{ "error": "AcceptedRisk not found in this project" }
```

An expired accepted risk returns `400` with the error message "This accepted risk has expired. Create a new one."

## GitHub Webhook

### `POST /api/webhooks/github`

Public to GitHub, authenticated by `X-Hub-Signature-256`.

| Condition | Status | Body |
|---|---:|---|
| Signature mismatch or missing signature prefix | 401 | `{ "error": "Unauthorized" }` |
| Missing `X-GitHub-Delivery` or `X-GitHub-Event` | 400 | `{ "error": "Missing GitHub webhook headers" }` |
| Invalid JSON body | 400 | `{ "error": "Invalid JSON body" }` |
| First successful delivery | 200 | `{ "ok": true }` |
| Duplicate delivery already processed | 200 | `{ "ok": true, "duplicate": true }` |
| Ignored event (`push`, `pull_request`) | 200 | `{ "ok": true, "ignored": true }` |
| Handler failure | 500 | `{ "error": "Internal server error" }` |

Replay behavior: safe to replay. The `WebhookDelivery` table reserves the delivery ID and skips only deliveries whose `processedAt` is already set. A prior failed dispatch can be retried.

Handled events: `installation`, `installation_repositories`. The `push` and `pull_request` events are acknowledged with `200 { ok: true, ignored: true }` **before** any `WebhookDelivery` row is written. They have no handler (there is no push-triggered re-audit), so they never take a delivery slot. You can unsubscribe the GitHub App from these two events in the App settings on GitHub; that is an operational step, not a code change.

Target note: older audit notes expected duplicate delivery to return `409`; current code returns `200 duplicate: true`.

## Action Endpoints

RPC-style actions use `POST` under the parent resource.

Examples:

- `POST /api/runs/{id}/cancel`: cancels a non-terminal run. Terminal runs return `409 { "error": "run_already_terminal", "status": "COMPLETED" }`.
- `POST /api/runs/{id}/continue`: no-op for active runs (`202`) and rejects terminal runs (`409`) with a hint to start a new run.
- `POST /api/runs/{id}/rescan`: rechecks resolved findings on a completed run; accepts optional `{ "findingIds": ["..."] }` with max 100 IDs. Before it reads the code, it fetches the branch of the run on a GitHub project and refreshes the working copy at that branch on a filesystem git source (the project's branch when the run stored none). On a GitHub project it returns `409` while a run or a single-domain re-audit of the project is active, and `409` with `code` `source_disconnected` or `installation_suspended` when the source is not reachable. A missing token, a clone that retention removed, or a failed fetch returns `400` with `errors.code` `github_token_missing`, `clone_missing` or `source_fetch_failed`. A branch that no longer exists returns `400` with `errors.code` `branch_not_found` on both source types. With Redis unavailable, a GitHub project returns `503` with `code` `recheck_lock_unavailable` or `audit_state_unknown`: the route cannot tell whether the clone is free. A re-check that loses its lock while it works returns `409` with `code` `recheck_lock_lost`. None of these changes a finding. Over the call cap (`AUDIT_RECONCILE_RESCAN_MAX_CALLS` × 10 findings) it returns `400` with `errors.code` `recheck_call_cap` before any work. On the instance key, a re-check over the project cap returns `402` `CAP_EXCEEDED`.
- `POST /api/runs/{id}/findings/mark-resolved`: marks visible open findings as resolved.
- `GET /api/runs/{id}/domains/{domain}/history`: the live result of the domain and the older results a re-audit replaced, with the match state of each pair.
- `GET /api/runs/{id}/domains/{domain}/finding-labels`: `{ "labels": { [findingId]: { "kind": "NEW" } | { "kind": "STILL_THERE", "since": ISO, "orEarlier": boolean } } }` for the visible live findings of a re-audited domain. It reads the stored matches only, with no model call. `since` is the date of the oldest result in the chain of matches that had the finding; `orEarlier` is true when the chain stops there (a failed or stale match, or the 20-result history limit). The labels are empty when the domain has no replaced result or when the match with the replaced result is not usable (`PENDING`, `FAILED`, stale, unreadable). `404` when the user has no live result for the domain.
- `GET /api/runs/{id}/domains/{domain}/compare/{olderResultId}`: the comparison of one older result with the live one. It returns the stored match groups (Fixed / Still there / New), or a side-by-side fallback when the match is missing or stale.
- `POST /api/runs/{id}/domains/{domain}/compare/{olderResultId}/match`: matches the pair on demand, under a Redis lock. A stored `COMPLETED` match that is not stale is returned as is, with no model call.
- `POST /api/projects/{id}/audit-one`: re-audits one domain of a completed run. Body: `{ "domain", "runId"?, "engine"?, "engineModel"? }`. `runId` is the run to re-score; without it, the route takes the project's latest COMPLETED run on the main branch. The re-audit reads the branch of that run. Returns `202` with `runId` and, for a filesystem git source, a `notice` that names the branch. A `runId` that is not a run of this project returns `404`. A run that is not COMPLETED, or an audit of the project in progress, returns `409`. A re-audit of an older run does not make it the project's latest run.
- `POST /api/projects/{id}/audit-one/dismiss`: removes the project's failed single-domain re-audit. Body: `{ "startedAt": number | null }`, the `startedAt` of the failure the page shows (`null` when that failure has none). It removes the failure only if it is still that one: another tab can replace it with a newer failure, and the newer one stays. Returns `{ "dismissed": true }`, or `{ "dismissed": false }` when the project holds no failure or a different one. It never removes a live re-audit's lock. A missing or invalid body returns `400`.

### Single-domain re-audit state

`GET /api/projects/{id}/audit-one` reports the project's single-domain re-audit: `{ "status": "idle" }`, `{ "status": "auditing", "domain", "runId", "startedAt", "elapsed", "phase", "phaseElapsed" }`, or a failure:

```json
{
  "status": "failed",
  "domain": "ACCESSIBILITY",
  "error": "Claude CLI reported an error: …",
  "runId": "run_123",
  "startedAt": 1764553076000,
  "failedAt": 1764553466000
}
```

The failure has no expiry, and a read never clears it. It stays until the next re-audit of the project replaces it or `POST /api/projects/{id}/audit-one/dismiss` removes it. `runId` is the run the re-audit re-scores; the domain page shows the progress and the failure only on that run. `runId` is `null` while a re-audit runs whose request named no run. `runId` and `failedAt` are `null` on a failure recorded before they existed. `startedAt` and `failedAt` are epoch milliseconds.

## OpenAPI

No machine-readable OpenAPI spec exists today. Future: evaluate generating `openapi.json` from Zod schemas in CI. Not implemented.

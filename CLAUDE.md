@AGENTS.md

# VibeAudit

Self-hosted code audit app. It runs 16 audit prompts against a codebase through Claude (API or CLI), Codex CLI or OpenRouter. It stores the results as grades and findings and shows them in a dashboard.

This file is for contributors and coding agents. Read [ARCHITECTURE.md](./ARCHITECTURE.md) for the full picture.

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Framework | Next.js 16 (App Router, Turbopack) |
| Language | TypeScript 5 (strict mode) |
| Database | PostgreSQL 17 (Docker) |
| ORM | Prisma 7 (`@prisma/adapter-pg`) |
| Auth | NextAuth v5 (Credentials, plus GitHub OAuth when configured; JWT sessions) |
| Queue | BullMQ + Redis 7 (audit, prompt-generation, repo-clone, graph-index, watchdog, retention workers) |
| LLM | Claude API (`@anthropic-ai/sdk`), Claude CLI, Codex CLI, OpenRouter |
| UI | Tailwind CSS 4 + shadcn/ui (radix-mira) + Radix |
| Validation | Zod |
| Logging | Winston + daily-rotate-file |
| Testing | Vitest + Playwright |
| Icons | lucide-react |

## Project Structure

The full tree and the layer rules are in [ARCHITECTURE.md](./ARCHITECTURE.md).

Key landmarks:

- `src/app/(dashboard)/` — protected pages. The layout checks the session.
- `src/app/auth/` — sign-in and register pages. They are public.
- `src/app/api/` — REST handlers. Always: auth → Zod → Prisma (scoped to `userId`) → `success()` / `serverError()`.
- `src/lib/public-surfaces.ts` — the only list of API prefixes that work without a session.
- `src/proxy.ts` — the request proxy (Next.js 16 name for middleware): rate limits, CSP, and the redirect to `/auth/login`.
- `src/lib/api/helpers.ts` — `getAuthSession`, `parseBody`, pagination, and response helpers.
- `src/lib/audit/` — engine clients, runner, parser, context builder, refinement, lineage.
- `src/lib/queue/` — BullMQ queues and workers.
- `src/lib/watchdog-constants.ts` — shared timings for the runner and the watchdog.
- `src/generated/prisma/` — Prisma client output (gitignored).

## Development

```bash
cp .env.example .env          # Set POSTGRES_PASSWORD, DATABASE_URL and AUTH_SECRET
docker volume create vibeaudit-oss_data    # First time only (external volumes)
docker volume create vibeaudit-oss_redis
docker compose up -d          # Postgres + Redis
npm install                   # Also runs `prisma generate`
npm run db:migrate            # Apply migrations
npm run db:seed               # Seed the 16 audit prompts
npm run dev                   # Next.js on port 3135 + the worker
```

`npm run dev` starts Next.js and the worker together. Use `npm run dev:next` for Next.js alone and `npm run worker:dev` for the worker alone.

If `docker compose` is not found, your Docker install has no Compose v2 plugin. Use the standalone `docker-compose` binary instead.

### Docker volumes

Postgres and Redis use **external volumes** with fixed names: `vibeaudit-oss_data` and `vibeaudit-oss_redis` (see `docker-compose.yml`). Without fixed names, Compose derives the volume name from the folder name. A renamed folder would then get new, empty volumes.

The cost: on a fresh clone you must run `docker volume create` once for each volume. Otherwise `docker compose up` fails with `external volume not found`. `docker compose down -v` does not delete external volumes.

The dev host ports come from `docker-compose.override.yml`, which Compose loads automatically. The base file publishes no ports.

### Tests

| Command | Suite |
|---------|-------|
| `npm run check` | TypeScript (`tsc --noEmit`) |
| `npm run lint` | ESLint |
| `npm run test:unit` | Unit tests (`tests/unit`) |
| `npm run test:integration` | Integration tests (`tests/integration`) |
| `npm run test:components` | Component tests (`tests/components`) |
| `npm run test:db` | Tests against a real `vibeaudit_test` database (`tests/db`) |
| `npm run test:migrate-check` | Migrations apply cleanly and match the schema |
| `npm run test:e2e` | Playwright end-to-end tests |

The Husky pre-commit hook runs lint and the unit tests.

## Key Patterns

### Explain the surprise (UX principle)
When the product shows something the user would not expect, or something that could read as a contradiction, add an inline note that explains it. Do not leave the user to guess. Example: a comparative-run export has a prose summary that covers only the new findings, but the body lists all findings. Label the prose "New observations" and add a note that it describes only the new part.

### Multi-tenant isolation
Every API route: `getAuthSession()` → scope all queries to `userId` → `where: { deletedAt: null }`. The app is single-user by design, but the `userId` scoping stays on every query.

### Soft deletes
All business entities use `deletedAt DateTime?`. Never hard delete. Always filter `deletedAt: null`.

### API route structure
Auth check → Zod validate → Prisma query (scoped to `userId`) → `success()` or `serverError()`.

### RPC-style action endpoints
Use action sub-resources for state changes that do not map to CRUD: `POST /api/runs/[id]/continue`, `POST /api/runs/[id]/cancel`, `POST /api/runs/[id]/rescan`. Keep the parent resource in the path. Use `POST`. Verify ownership before the action. Return the updated state or a short action result.

### Ownership verification (nested resources)
Verify that the parent resource belongs to the user before you read or change a child resource.

### Public surfaces
Only three API prefixes work without a session: `/api/auth`, `/api/webhooks` and `/api/health` (`PUBLIC_API_PREFIXES` in `src/lib/public-surfaces.ts`). The public pages are `/auth/login`, `/auth/register` and `/auth/error` (`publicRoutes` in `src/proxy.ts`). Every other request without a session cookie gets a 307 redirect to `/auth/login`. `/` redirects to `/dashboard` (`src/app/page.tsx`). To open a new public API prefix, add it to `PUBLIC_API_PREFIXES`; do not add an inline list to the proxy. Outside production, the proxy also lets the `/visual-harness/*` pages through without a session (`devOnlyPublicRoutes` in `src/proxy.ts`); each of those pages calls `notFound()` in production.

The proxy also refuses a state-changing request (any method except GET, HEAD and OPTIONS) from another origin with `403 { "error": "ORIGIN_MISMATCH" }`. It runs after the rate limits and before the session gate, so a cross-site POST without a cookie gets 403, not the redirect. The rule (`checkSameOrigin` in `src/lib/net/same-origin.ts`) refuses a `Sec-Fetch-Site` other than `same-origin` or `none`, an `Origin: null`, and an `Origin` that is not the instance origin: `AUTH_URL`, else `NEXT_PUBLIC_APP_URL` (`instanceOrigin` in `src/lib/instance-origin.ts`). A request with neither header is not from a browser and passes. The GitHub webhook and the Auth.js actions (`signin`, `signout`, `callback`, `session`) are exempt (`ORIGIN_CHECK_EXEMPT_PREFIXES` / `isOriginCheckExempt` in `src/lib/public-surfaces.ts`); app routes under `/api/auth`, such as `register` and `connected-accounts`, are not. To exempt a new path, add its prefix to `ORIGIN_CHECK_EXEMPT_PREFIXES` with the reason the route is safe from another origin (its own signature or CSRF token), and update the pinned lists in `tests/unit/proxy-same-origin-routes.test.ts` and `tests/unit/lib/public-surfaces.test.ts`. A client `fetch` that changes state targets a relative `/api/` path; `tests/unit/no-cross-origin-fetch.test.ts` guards that.

### Session cookies
`sessionCookieNames()` in `src/lib/auth/cookie-names.ts` names the Auth.js cookies: `vibeaudit.session-token`, `vibeaudit.csrf-token` and `vibeaudit.callback-url`, plus the OAuth check cookies of a GitHub sign-in: `vibeaudit.pkce.code_verifier`, `vibeaudit.state` and `vibeaudit.nonce`. It also names the state cookie of the GitHub App manifest flow: `vibeaudit.github-app-state`. When the instance URL (`AUTH_URL`, else `NEXT_PUBLIC_APP_URL`) is https, every one of these names gets the `__Host-` prefix, so another host on the same domain cannot set or replace the cookie. The proxy does not read an old `__Secure-` session cookie. A new cookie that carries authority gets its name from `sessionCookieNames()` and uses `Path=/`. The "last used" sign-in badge reads the `vibeaudit.last-signin-provider` cookie. It is a display hint and keeps its name.

The session JWT carries `sessionVersion` and `claimsCheckedAt`. Only sign-in writes `sessionVersion`, a copy of `User.sessionVersion`. When `claimsCheckedAt` is older than `SESSION_REVALIDATE_MS` (5 min, `src/lib/auth/session-constants.ts`), the `jwt` callback reads `role`, `isSuperAdmin` and `sessionVersion` from the user row again (`revalidateSessionToken` in `src/lib/auth/session-revalidation.ts`). No row, or another version, closes the session. A read never adopts the version of the row. The client payload of `POST /api/auth/session` never enters the token.

### Audit run watchdog
`watchdog` is a BullMQ repeating job. `scripts/worker.ts` starts it. Every 5 minutes it scans all active runs (`ACTIVE_AUDIT_STATUSES` in `src/lib/audit/run-statuses.ts`: every `PREPARING_*` status, including `PREPARING_CHECKLIST`, plus `PENDING`, `RUNNING`, `PARSING`, `REFINING` and `RECONCILING`). It confirms that a run is stale with a Redis snapshot. Then `requeueForPhase` puts the run back on the queue for its phase: repo-clone, graph-index, prompt-generation, or the audit queue with `continueRun: true`.

There are two stale windows. A `PREPARING_*` run is stale after **10 min** (`WATCHDOG_PREPARING_STALE_MS`). Every other phase is stale after **60 min** (`WATCHDOG_STALE_MS`). The scan queries on the shorter window and applies the per-status threshold in the loop. The 60-min window stays above `AUDIT_DOMAIN_TIMEOUT_MS` (45 min): a stuck per-domain CLI call must hit its own timeout before the watchdog re-queues the run, or the two recovery paths race. `tests/unit/lib/watchdog-constants.test.ts` guards that order.

The scan pages by `updatedAt` and `id`. It reads the four queues once per scan, only when a confirmed stale run needs recovery. A disconnected project fails immediately. An enqueue failure leaves both the snapshot and the retry budget intact.

`AuditRun.retryCount` counts successful requeues. The job id includes the retry number. After enqueue the watchdog advances the counter only if the same run phase and previous count still match. After 3 retries, a confirmed stale run with no waiting job is marked `FAILED`. Do not use BullMQ attempts for this: queue attempts reset across restarts.

`AWAITING_CHECKLIST_APPROVAL` is **not** in `ACTIVE_AUDIT_STATUSES`. A run can wait days for checklist approval, so the watchdog never scans it. The status is in `RUN_SLOT_STATUSES` (`ACTIVE_AUDIT_STATUSES` plus `AWAITING_CHECKLIST_APPROVAL`). The `audit_runs_one_active_per_project` index lists exactly that set, so the waiting run still holds the project's single run slot.

Heartbeats keep healthy long phases out of the stale window. A heartbeat (`withAuditRunHeartbeat` / `startAuditRunHeartbeat` in `src/lib/audit/run-heartbeat.ts`) writes two clocks on `audit_runs`: `updatedAt` on every tick (the process is alive) and `lastProgressAt` only when the phase made progress (the run is advancing). For the progress-tracked phases (`PROGRESS_TRACKED_STATUSES`: `PREPARING_PROMPTS`, `PREPARING_CHECKLIST`, `RUNNING`, `PARSING`, `REFINING`, `RECONCILING`) the watchdog reads `lastProgressAt`, so a hung call that keeps `updatedAt` fresh still reads as stale. For the opaque phases (`PREPARING_CLONE`, `PREPARING_INDEX`, `PENDING`) it reads `updatedAt`. Graph indexing has its own 20-minute deadline across preparation, diff, indexing and enrichment. Its 60-second heartbeat signals liveness. The runner (`src/lib/audit/runner.ts`), the prompt-generation worker, the refinement engine and the reconcile step all run a heartbeat. The prompt-generation heartbeat ticks every 60 s, faster than the scan, so the 10-min window never fires on a healthy run. Keep the stale windows, the scan interval and the snapshot TTL aligned in `src/lib/watchdog-constants.ts`.

### Audit refinement pipeline
After `runAudit` parses the output, the audit worker sets the status to `REFINING` and runs `src/lib/audit/refinement/`. The phases run in a fixed order: **format → evidence → reviewer → dedupe → visibility → scoring** (`RULE_PHASE_ORDER` in `src/lib/audit/refinement/rules/registry.ts`). A failing rule downgrades the refinement to `PARTIAL_FAILED`. An engine-level failure sets `AuditRefinementRun.status = FAILED`, but the audit run still completes and readers fall back to the raw grades and findings.

**Raw-immutability invariant, with one exception (secrets):** refinement NEVER overwrites `Finding.description`, `Finding.suggestion` or `Finding.codeSnippet`. Everything stays byte-identical to what the auditor wrote. The one exception is detected secrets. They are redacted in place at the parse boundary, before the first DB write, so refinement never sees them in cleartext.

> **Secrets are never stored in cleartext.** The app audits your code, and a copy of your secrets in its database is a liability. `redactSecrets` (`src/lib/audit/secret-redaction.ts`) is the single source of the patterns and the masking. It runs in `runDomain` (markdown and LLM findings) and in `persistStaticFindingsForResult` (static findings), before the first DB write. It detects:
> - API keys with a known prefix: `sk-`, `ghp_`, `github_pat_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `xkeysib-`, `cal_live_`, Stripe `sk_live_` and `rk_live_`, AWS `AKIA` and `ASIA` (the prefix and exactly 16 characters);
> - env assignments with an UPPERCASE name: `*SECRET*=`, `*TOKEN*=`, `*PASSWORD*=`, `*API_KEY*=`, `*PRIVATE_KEY*=`, with the value bare or between quotes (`API_KEY="…"`, `API_KEY='…'`);
> - connection strings of the form `proto://user:pass@host`.
>
> The raw value is destroyed and never reaches Postgres. API keys keep their prefix (`sk-***REDACTED***`) so you know which key to rotate. Env-assignment and connection-string credentials are masked fully. The redaction is lossy on purpose: there is no recovery copy, and old reports are not reprocessed when the patterns improve. Coverage is a heuristic (prefix list + keywords), not a semantic check. Secrets outside the list are missed, for example hardcoded passwords, a secret under a lowercase name and an assignment with spaces around the `=`. There is no read-time masking: readers serve findings as stored.
>
> The redaction runs in linear time, so one file in the audited repo cannot block the worker. That needs four length limits: an env name of at most 128 characters on each side of the keyword, a quoted env value of at most 512 characters on one line, a connection-string scheme of at most 32 letters, and a userinfo (user and password) of at most 512 characters. Past a limit the value is not redacted. The limits count the text as written: every pattern, the logger's email and Bearer patterns included, runs on the original text, and the masks apply in one pass. A caller that cuts text at a character position uses `redactThenCap`: it redacts first and cuts after, so a secret on the cut is never left half in cleartext. The logger is the one exception: it cuts a value over 256 000 characters before redaction, on the last whitespace of the window, or on the last whitespace before a quoted assignment that this cut would split. Static-analyzer evidence is capped at 8 000 characters, after redaction.

The reviewer result is cached in Redis for 30 days. The key is `sha256(projectId : fingerprint : snippetHash : PROMPT_VERSION : model)`: a verdict for one project never serves another. `AUDIT_REFINEMENT_REVIEWER_BUDGET_USD` (default `0.50`) is a soft pre-flight bound on reviewer spend. **Engine routing:** the reviewer calls `sendQualityPrompt` (`src/lib/audit/quality-llm.ts`), like `src/lib/audit/rescan.ts`. On the API engines it runs `AUDIT_QUALITY_MODEL` (default `claude-sonnet-4-6`) on the run's key: the instance key, or the user's own key on a BYOK project. On the CLI engines (`claude_cli`, `codex_cli`) it runs through the configured CLI, on the account the CLI is logged in to, so CLI audits need no Anthropic API credits. Codex quality calls run at `low` reasoning. The USD budgets bound only the calls on the instance key. A call cap bounds each quality phase in one run, on every engine, CLI and BYOK included: `AUDIT_REFINEMENT_REVIEWER_MAX_CALLS` (default 50 reviewer calls, 500 findings), `AUDIT_RECONCILE_RESCAN_MAX_CALLS` (default 50) and `AUDIT_RECONCILE_MATCH_MAX_CALLS` (default 100). At the cap, the phase stops as it does on an exhausted budget, with its own diagnostic. The reviewer marks the refinement `PARTIAL_FAILED` with `reviewer_call_cap_reached`, the semantic match leaves the rest unmatched, and the rescan leaves the rest without a verdict (`STILL_PRESENT`). With the default values, the USD budget stops an instance-key phase first.

### Findings: lifecycle, lineage and ordering
The invariants you must know. Full detail: `ARCHITECTURE.md` and `docs/00_reference/RUN-LIFECYCLE.md`.
- **Status lifecycle** `OPEN → RESOLVED → FIXED`. `FIXED` is a **locked terminal state**. Every path that changes `Finding.status` must refuse `FIXED` rows. `PATCH /api/findings/[id]` and the bulk re-check enforce this on the server; a disabled button in the UI is not enough. The accepted status is `ACCEPTED_RISK` (there is no `ACCEPTED`).
- **Comparative runs are opt-in.** A run links `AuditRun.previousRunId` and gets a `RECONCILING` phase (`reconcileCrossRun`, idempotent on `reconciledAt`) **only when the request sets `comparative: true`** and the project has an earlier COMPLETED run on the same branch. Only `findComparativeBaseline()` (`src/lib/audit/run-baseline.ts`) picks that run; the launch, the estimate and the project page all use it. A default run is standalone: no `previousRunId`, no reconcile cost. A comparative run copies the carried-over and resolved findings of the previous run forward (`Finding.lineageStatus`, original wording, `copy:` fingerprint derived from the destination result ID and `carriedFromFindingId`). Grades are re-scored on the visible `CARRIED_OVER + NEW` findings.
- **Severity counts.** Every surface that shows a run's counts, grade or score (project page, projects list, sidebar) shows the latest COMPLETED run on the main branch (`LAST_COMPLETED_RUN_ARGS`). A run on another branch (`AuditRun.offMain`) never changes the project's grade, counts or trend; only its own report shows them. It counts the grade-bearing set: `deletedAt: null`, `visibleInReport: true`, status OPEN or RESOLVED, at `reviewedSeverity ?? severity`. The filter is `GRADE_BEARING_FINDING_WHERE`; the counters are `countGradeBearingByResult` and `liveGradesForRuns` (`src/lib/findings/live-counts.ts`). Never write a new severity `groupBy`. Never cache the counts: a cached count goes stale after a status change.
- **A partial run has no overall grade.** Only `runCoverage()` (`src/lib/audit/run-coverage.ts`) says which domains of a run have a valid result (ADR-45). Only `computeRunOverallGrade()` computes the stored overall grade; a missing grade stays `null` and never becomes a number (ADR-46).
- **A single-domain re-audit moves triage marks.** `runDomainMatch` (`src/lib/audit/domain-match/`) pairs the older and the newer findings of the domain (one `DomainResultMatch` per result pair, ADR-01). It copies a `FALSE_POSITIVE` or `ACCEPTED_RISK` mark onto a newer finding that is still `OPEN` and records the origin in `Finding.markMovedFromId` (ADR-02).
  Kill switch: `AUDIT_DOMAIN_MATCH_ENABLED=false`. Spend bound: `AUDIT_RECONCILE_MATCH_BUDGET_USD`.
- **Tier ordering.** Only `tierOf()` in `src/lib/findings/tiers.ts` computes a finding's visual tier (Active / Accepted risk / Resolved-Fixed). Never re-implement tiering inline; both finding lists import it. It is pure presentation: no schema, no endpoint, no DB `orderBy`.

### Auto-start chain (new project → first audit)
When a project is created with `autoStartFirstAudit: true`, `POST /api/projects` creates the `Project` and its first `AuditRun` in one transaction. The run starts in `PREPARING_CLONE`, `PREPARING_INDEX` or `PREPARING_PROMPTS`, depending on the source and the graph state. After the commit, the route calls `enqueueForPhase` (`src/lib/queue/enqueue-for-phase.ts`), which hands the run to repo-clone, graph-index, prompt-generation or audit. If the enqueue fails after the commit, the route marks the new run `FAILED`, sets `failedPhase`, stores the error, and returns a safe server error. The user then has a real run row to inspect or retry. A failure in a later worker marks the run `FAILED` and sets `failedPhase`.

Kill switch: `AUDIT_AUTO_START_ENABLED=false` makes `POST /api/projects` ignore `autoStartFirstAudit` and create projects without auto-start. Use it when you ship a change to this chain.

### GitHub source integration (App + PAT + filesystem)
`Project.repoType` has three values: `filesystem`, `github_pat` and `github_app`. Workers and route handlers get credentials through one shim: `getCredentialForProject(projectId)` in `src/lib/github/credentials.ts`. It returns a discriminated union (`fs | pat | app | disconnected`). Never branch on `repoType` by hand in new code; use `isGithubRepoType(type)` from `src/lib/schemas/project.ts`.

A filesystem project is never read at `repoPath`. Workers and routes read its working copy `<CLONE_BASE_DIR>/fs/<projectId>` (`src/lib/repo/fs-working-copy.ts`); the source is mounted read-only. Workers, retention and web actions that refresh the copy share a project lock. Use the session-bound client from `acquireProjectLock` for writes to project preparation state. Hold the lock until every process using the checkout has stopped. Every build of the copy checks the source against `FS_PROJECT_ROOT` again (`assertFilesystemRepoAllowed`): a source outside the root fails with `source_outside_root`, a blank root or the switch off with `filesystem_disabled`.

The new-project Filesystem step has a folder browser: `GET /api/projects/discover/filesystem` (`src/lib/repo/fs-browse.ts`). Any signed-in user may call it, because any user can already create a project from any path inside `FS_PROJECT_ROOT`. It lists folder names only. It applies the same bounds as `assertFilesystemRepoAllowed`: realpath on both sides, nothing outside `FS_PROJECT_ROOT`, the clone base directory hidden.

App installations live in `GithubInstallation`: one row per GitHub installation, owned by one user: the first who claims it with proof from their own GitHub token. Nothing rewrites the owner after that (ADR-14). Installation tokens are short-lived and read-only: a token covers one repository with `contents: read`, or the whole installation with `metadata: read` (ADR-04). They are cached in Redis for 50 min, encrypted with a key derived from `AUTH_SECRET`, at `gh:install:{id}:g{gen}:repo:{repoId}:token` (one repository) or `gh:install:{id}:g{gen}:token` (the installation), and never stored in the database. Invalidation increments `gh:install:{id}:gen`; the old keys expire on their TTL. The `WebhookDelivery` table makes webhooks idempotent on `X-GitHub-Delivery`. On `installation.deleted` and `installation_repositories.removed`, the handler sets `Project.disconnectedAt` and `disconnectReason` and sends one disconnect email per event.

Every path that uses a `github_app` repo for a user (create, Change source, launch, re-check, manual clone) first runs the access check in `src/lib/github/repo-access.ts` (`checkProjectGithubAccess` / `checkCandidateGithubAccess`): the user token and the installation token must read the same repo id. A GitHub outage fails closed (ADR-15).

The GitHub App is optional. Its six `GITHUB_APP_*` env vars are all-or-nothing (`validateEnv()` throws on a partial set). Without them, the GitHub OAuth provider is not registered (`src/lib/auth.ts`), sign-in works with credentials only, and repos come from a PAT or the filesystem.

### Logging
Never use `console.log`. Use `log.info()`, `log.apiCall()`, `log.auth()` and `log.error()` from `@/lib/logger`.

## Ports

| Service | Port |
|---------|------|
| Next.js dev | 3135 |
| PostgreSQL (`vibeaudit-oss-db`) | 5448 |
| Redis (`vibeaudit-oss-redis`) | 6382 |

## Database

- Prisma 7 with `@prisma/adapter-pg`. The config is `prisma.config.ts` in the repo root.
- Generator output: `src/generated/prisma` (gitignored).
- `prisma/schema.prisma` has 28 enums and 30 models.
- `AuditRun.retryCount` stores watchdog recoveries (see "Audit run watchdog").
- A migration that drops a column breaks every process that still runs the old code on the same database, because Prisma reads every column of the model. Before `npm run db:migrate`, stop the dev servers and workers of every checkout that uses the database; start them again after the migration.

## Admin

There are two admin flags on `User`. `role = ADMIN` opens prompt management and the worker-health endpoint. Filesystem discovery is open to any signed-in user. `isSuperAdmin = true` opens the higher-risk controls: the audit engine, run telemetry, refinement reruns, graph skip and cap overrides. Set them with Prisma Studio (`npm run db:studio`). Details: `docs/00_reference/BUSINESS_RULES.md`.

The first account on an empty instance gets both flags; later accounts are USER, and only with `ALLOW_SIGNUP=true`.
A forgotten password has no email reset: `npm run user:set-password -- --email <email>`.

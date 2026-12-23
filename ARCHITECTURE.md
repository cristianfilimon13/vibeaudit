# VibeAudit — Architecture

> High-level technical overview. The code is the source of truth; update this file when you change a flow it describes.
> Supporting detail: `docs/00_reference/` (API, ENGINES, RUN-LIFECYCLE, BUSINESS_RULES, GLOSSARY).

**Last updated:** 2026-11-13

---

## Overview

VibeAudit is a self-hosted code audit app. You connect a codebase: a local folder, a GitHub repo through a GitHub App, or a GitHub repo through a personal access token (PAT). The app clones the repo, optionally builds a code graph, generates stack-specific audit prompts, and runs **16 audit prompts**, one per domain. The prompts run on the Claude API, the Claude CLI, the Codex CLI or OpenRouter. The results land in Postgres. The dashboard shows letter grades (A++ down to E), findings with a severity, run-to-run trends and comparisons.

The web app is Next.js 16 on port 3135 in dev. Long audits run in a separate BullMQ worker process backed by Redis. The audit prompts stay on the server; the UI shows only the domain, the name, the grades and the findings.

The app is single-user by design, but every query is still scoped to `userId`. Out of scope: an IDE plugin, auto-fix, a CI gate and multi-user organizations.

## Tech Stack

### Frontend

| Technology | Version | Purpose |
|------------|---------|---------|
| Next.js | 16.5.0 (App Router, Turbopack) | React framework |
| React | 19.2.4 | UI library |
| TypeScript | 5, strict mode | Type safety |
| Tailwind CSS | 4 + `@tailwindcss/typography` | Styling |
| shadcn/ui (Radix) | radix-mira preset | Headless components |
| TanStack Table | 8.21 | Data tables |
| React Hook Form + Zod | 7.72 / 4 | Forms and validation |
| `lucide-react` | 1.7 | Icons |
| `react-markdown` + `react-syntax-highlighter` | 10 / 16 | Render audit reports |

### Backend

| Technology | Version | Purpose |
|------------|---------|---------|
| Next.js API routes | 16.5.0 | REST endpoints |
| Prisma + `@prisma/adapter-pg` | 7.10.1 | ORM (config in `prisma.config.ts`, client output in `src/generated/prisma`) |
| PostgreSQL | 17 (Docker) | Primary database |
| NextAuth | 5.0.0-beta.32 (`@auth/prisma-adapter`) | Auth (Credentials, optional GitHub OAuth, JWT sessions) |
| BullMQ + Redis | 5.81.6 / 7 | Job queues and workers |
| `@anthropic-ai/sdk` | 0.91.1 | Claude API (instance key or BYOK) |
| `openai` | 6.45 | OpenRouter client |
| `@octokit/rest` + `@octokit/auth-app` | 22 / 8.2 | GitHub App JWT and installation tokens (server-only) |
| `better-sqlite3` | 12 | Reads the per-repo code graph index |
| Winston + daily-rotate-file | 3.19 / 5 | Structured logging |
| Resend | 6.12 | Optional transactional email |
| Sentry (`@sentry/nextjs`) | 10.78.0 | Optional error reporting |

Email and Sentry are optional. The super-admin saves the Resend key and the sender in Settings → Integrations (`app_settings` key `email.resend`, the key encrypted with an `AUTH_SECRET`-derived key). Without a saved key, `sendEmail` uses `RESEND_API_KEY` and `EMAIL_FROM` from the env file (`src/lib/notifications/email-config.ts`). Without either, it logs a skip and sends nothing. Without a Sentry DSN, Sentry stays off.

Sentry is a third party: it gets no credential and no query string. The three `Sentry.init` calls (server `src/instrumentation.ts`, browser `src/instrumentation-client.ts`, worker `scripts/worker.ts`) spread the same `SENTRY_SHARED_OPTIONS` from `src/lib/sentry/options.ts`. The module is isomorphic: no Node import, no logger. It has two layers:

- **Layer 1, `dataCollection`.** The SDK option, with every category written out: no user info, no cookies, no HTTP bodies, no query parameters, no GraphQL, gen-AI or database query data, and only the headers in `SENTRY_HEADER_ALLOWLIST` (`accept`, `content-type`, `content-length`, `host`, `origin`, `referer`, `sec-fetch-site`, `sec-fetch-mode`, `sec-fetch-dest`, `user-agent`, `x-request-id`). `stackFrameVariables` is off; `frameContextLines` remains 7. One missing key resolves to the SDK default, where everything is on, so a test compares the object with the options the SDK resolves.
- **Layer 2, the `beforeSend`, `beforeSendTransaction` and `beforeSendSpan` hooks.** They are the tested guarantee, because some integrations ignore `dataCollection`. They drop `request.cookies`, `request.data`, `request.query_string` and the query-only span keys (`url.query`, `http.query`). They keep only the allowlisted request headers, also as span attributes. They cut the userinfo, the query and the fragment from every URL field: the request URL, the referer, `contexts.nextjs.request_path`, the transaction name (also its copy in the envelope header), the span URL keys and descriptions, and the breadcrumb `url`, `from` and `to`. They mask a GitHub App manifest code as `/app-manifests/[redacted]`, in URLs and in the message and exception values. Every retained string passes through `scrubText` and the logs' secret scrubber (`src/lib/log-scrub.ts`), recursively through exception values, contexts, breadcrumbs and `extra`, including the SDK's `extra.__serialized__` copy of a rejected object. Local variables do not leave: the shared options set `includeLocalVariables: false` and `stackFrameVariables: false`.

A scrub that throws drops the event (`null`). A span cannot be dropped, so it leaves without its description and its data. What Sentry still gets for a failed request: the path, the route template, the method and `x-request-id`, which finds the request in the Winston logs. `tests/unit/no-unscrubbed-sentry-init.test.ts` fails on a `Sentry.init` without the shared options.

### Tests

| Technology | Purpose |
|------------|---------|
| Vitest | Unit, integration, component and DB tests (`npm run test:unit`, `:integration`, `:components`, `:db`) |
| Playwright | End-to-end tests (`npm run test:e2e`) |

---

## Project Structure

```
src/
├── app/
│   ├── (dashboard)/         # protected pages; the layout checks the session
│   │   ├── dashboard/
│   │   ├── projects/[projectSlug]/runs/[runSlug]/domains/[domain]/
│   │   └── settings/
│   ├── auth/                # login, register, error pages (public)
│   ├── help/                # in-app help pages (session required)
│   ├── dev/                 # design primitive sandbox (404 in production)
│   ├── page.tsx             # `/` → redirect to /dashboard
│   └── api/                 # REST handlers (admin, auth, projects, runs, findings, user, webhooks, health, …)
├── lib/
│   ├── api/helpers.ts       # getAuthSession, parseBody, success/serverError, paymentRequired, …
│   ├── public-surfaces.ts   # the API prefixes reachable without a session
│   ├── audit/               # runner, parser, context builder, prompt generator, engine clients
│   │   ├── claude-client.ts        # direct Anthropic Messages API
│   │   ├── claude-sdk-client.ts    # custom Messages API tool-use loop (not the official Agent SDK)
│   │   ├── claude-cli-client.ts    # Claude CLI subprocess
│   │   ├── codex-cli-client.ts     # Codex CLI subprocess
│   │   ├── openrouter-client.ts    # OpenRouter
│   │   ├── graph/                  # code graph indexing
│   │   ├── lineage/                # comparative reconcile (lineage keys, matching, re-scoring)
│   │   ├── refinement/             # quality gate (deterministic rules + LLM reviewer)
│   │   ├── static-analyzers/
│   │   └── tools/                  # tool definitions for the tool-use loops
│   ├── checklist/           # compiled-checklist engine (see "Checklist engine")
│   ├── queue/               # BullMQ queues and workers (see "Background Jobs")
│   ├── findings/            # triage: bulk actions, tiers, live grade
│   ├── usage/               # API usage tracking, caps, pricing, pre-run estimate
│   ├── notifications/       # Resend email + templates
│   ├── github/              # PAT validation, repo discovery, App client, installation sync, webhook handlers, credential shim
│   ├── auth/                # first-account bootstrap, OAuth bootstrap context, encrypting adapter, cookie names, connected accounts, last-sign-in cookie
│   ├── crypto/              # encryption for stored secrets (Anthropic key, GitHub PAT, OAuth tokens)
│   ├── retention/           # technical retention sweeps
│   ├── redesign/, schemas/  # UI tokens + Zod schemas
│   ├── env.ts               # Zod validation of the environment
│   ├── watchdog-constants.ts        # shared timings (runner + watchdog)
│   ├── logger.ts                    # Winston log helpers
│   └── prisma.ts                    # ORM client
├── components/
│   ├── ui/                  # shadcn primitives
│   ├── redesign/            # v3 visual primitives (see docs/00_reference/DESIGN.md)
│   └── audit/, findings/, dashboard/, settings/, …  # feature components
├── generated/prisma/        # Prisma client output (gitignored)
└── proxy.ts                 # Next.js 16 request proxy (the old middleware)
prisma/
├── schema.prisma            # Database models and enums
├── migrations/
└── seed.ts                  # the 16 audit prompts
scripts/
├── worker.ts                # standalone BullMQ worker entrypoint
├── checklist/               # checklist compile CLI + Opengrep install
└── …                        # see scripts/README.md
tests/
├── unit/   integration/   components/   db/   checklist-engine/   e2e/
docs/
└── 00_reference/            # long-term reference docs
```

---

## Layered Architecture

```
┌─────────────────────────────────────────────────────┐
│  Presentation (pages, components)                   │
├─────────────────────────────────────────────────────┤
│  API routes / controllers                           │
│  → Auth → Validate → Execute → Log → Respond        │
├─────────────────────────────────────────────────────┤
│  Services (business logic)                          │
├─────────────────────────────────────────────────────┤
│  Data access (ORM)                                  │
└─────────────────────────────────────────────────────┘
```

Rules:
- API routes are thin. Business logic lives in services.
- Services do not import from the presentation layer.
- Components do not reach into the ORM. Use API routes, or server-side data loading in Server Components.

---

## Request Gating

`src/proxy.ts` runs on every request except static assets. In order, it:

1. Applies per-IP rate limits (Redis): `/api/auth/register` 20 per 15 min, `/api/auth` 200 per 15 min, `/api/health` 600 per min, every other `/api/` path 100 per min. A limit matches the path segment by segment, after one decode and with repeated slashes merged. The key holds the client IP, not the raw header: an IPv4 address whole, an IPv6 address as its /64 network, and every invalid value in one shared bucket (`rateLimitIpKey` in `src/lib/net/client-ip.ts`). Sign-in also limits attempts per email, whatever the IP: 10 per 15 min, in `authorize()` (`src/lib/auth/login-attempts.ts`).
2. Refuses a state-changing request (any method except GET, HEAD and OPTIONS) from another origin with `403 { "error": "ORIGIN_MISMATCH" }`, public paths included, cookie or not. `checkSameOrigin` (`src/lib/net/same-origin.ts`) refuses a `Sec-Fetch-Site` other than `same-origin` or `none`, an `Origin: null`, and an `Origin` that is not the instance origin: `AUTH_URL`, else `NEXT_PUBLIC_APP_URL`, read at run time (`runtimeInstanceOrigin` in `src/lib/instance-origin.ts`). A request with neither header is not from a browser and passes. The GitHub webhook and the Auth.js actions (`signin`, `signout`, `callback`, `session`) are exempt (`ORIGIN_CHECK_EXEMPT_PREFIXES` in `src/lib/public-surfaces.ts`): each has its own signature or CSRF token.
3. Sets a nonce-based Content-Security-Policy on page requests.
4. Lets public paths through. The public API prefixes are `PUBLIC_API_PREFIXES` in `src/lib/public-surfaces.ts`: `/api/auth`, `/api/webhooks` and `/api/health`. The public pages are `/auth/login`, `/auth/register` and `/auth/error`.
5. Redirects every other request without a session cookie (307) to `/auth/login?callbackUrl=…`. A signed-in user who opens an `/auth/*` page goes to `/dashboard`.

For the session, the proxy only checks that the cookie exists. Every protected API route validates the JWT session with `getAuthSession()`, and the `(dashboard)` layout validates it with `auth()`, the call `getAuthSession()` wraps. `trustHost: true` in `src/lib/auth.config.ts` is safe because `validateEnv()` requires `AUTH_URL` in production (`tests/unit/lib/env.test.ts` guards that rule), and Auth.js then takes the request URL from `AUTH_URL`, not from the `Host` header.

`/` redirects to `/dashboard` (`src/app/page.tsx`). There is no landing page.

### Sign-in

NextAuth v5 (`src/lib/auth.ts`, edge config in `src/lib/auth.config.ts`) with JWT sessions (30 days).

- **Credentials** are always on. Sign-in needs a password and `User.emailVerified`. There is no email-verification flow: every new account gets `emailVerified` set when it is created. The protection is `allowDangerousEmailAccountLinking: false` (`src/lib/auth.ts`): a GitHub sign-in never joins an existing account by its email. Without it, a GitHub account that shows the same email would take over a password account whose email nobody verified. `tests/unit/lib/auth-github-provider.test.ts` pins the flag. A password has at least 8 characters and at most 72 bytes, bcrypt's input limit; `passwordPolicyError` (`src/lib/auth/password-policy.ts`) is the same rule for `POST /api/auth/register`, the register form and the CLI reset.
- **First account.** `createUserWithBootstrap()` in `src/lib/auth/bootstrap-user.ts` creates every new user: for `POST /api/auth/register` and for a first GitHub sign-in (see below). It runs in one transaction under `pg_advisory_xact_lock(BOOTSTRAP_LOCK_KEY)`, in this order: `user.count() > 0` without `ALLOW_SIGNUP=true` → `SIGNUP_CLOSED`, no row; then an email that exists → `EMAIL_TAKEN`; then `user.count() === 0` → the new user gets `role: ADMIN` and `isSuperAdmin: true`, otherwise a `USER`. The closed check comes before the email check, so a closed instance gives the same answer for every email and does not show which emails have an account. With an OAuth account in the input, the `Account` row (access token encrypted, no refresh or id token) is inserted in the same transaction.
- `POST /api/auth/register` validates the body, then asks `isSignupOpen()`: closed → `403 { error: "SIGNUP_CLOSED" }` before any bcrypt hash, so a refused request costs one `user.count()`. Open → it hashes the password (bcrypt, cost 12) and calls the service: `201`, `403 { error: "SIGNUP_CLOSED" }`, or `400` for an email that is taken (only with `ALLOW_SIGNUP=true`). The preflight takes no lock. The service still decides under the lock, so of two parallel sign-ups on an empty instance one gets `SIGNUP_CLOSED` after its hash. An invalid body gets `400` before the preflight.
- The pages follow `isSignupOpen()` (`count === 0 || ALLOW_SIGNUP`, no lock, display only). `/auth/login` on an empty instance shows the first-account form instead of the login form, and shows the "Register" link only while registration is open. `/auth/register` redirects to `/auth/login` when registration is closed and on an empty instance (where `/auth/login` shows the first-account form). When the first-account form gets a refusal (another account was created first), it offers "Sign in".
- A forgotten password has no email reset. `npm run user:set-password -- --email <email>` (`scripts/set-password.ts`) reads a new password from stdin and writes its bcrypt hash. It also sets `emailVerified` when it is empty, because password sign-in refuses an account without it. The same write increments `User.sessionVersion`, so every session issued before the reset closes at its next check (at most 5 minutes). It also resets the sign-in attempt limit for that email (`clearLoginAttempts`), so the new password works at once. When Redis does not answer, the password still changes: the command prints that the limit was not reset, and the limit ends on its own within 15 minutes.
- **GitHub OAuth** is on only when `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET` are set. It uses the same GitHub App as the repo integration. `allowDangerousEmailAccountLinking` is `false`.
- **A new GitHub account goes through the first-account rule.** NextAuth gives the adapter's `createUser` the profile only, so the account travels in a per-request context. `src/app/api/auth/[...nextauth]/route.ts` runs every NextAuth request in `runWithOAuthBootstrapContext()` (`src/lib/auth/oauth-bootstrap-context.ts`, an `AsyncLocalStorage`).
  - The `signIn` callback signs in a GitHub account that is already linked, also with registration closed. For an unknown account it does a preflight with `isSignupOpen()`. Open → it puts the account in the context. Closed → it redirects to `/auth/error?reason=signup_closed`. Exception: a signed-in user who connects GitHub from Settings. NextAuth then links the account to that user and does not call `createUser`. The callback reads that user from the linking session (below), never from `auth()`.
  - `encryptingAdapter` (`src/lib/auth/encrypting-adapter.ts`) overrides `createUser`. It takes the account from the context and calls `createUserWithBootstrap()`, so the `User` (final role, `isSuperAdmin`, `emailVerified`) and its `Account` are written in one transaction under the lock. The first JWT already carries the admin rights. No account in the context → it throws (fail closed).
  - `SIGNUP_CLOSED` under the lock (another sign-up won after the preflight) → `createUser` marks the refusal in the context and throws. NextAuth only sees a generic error. The route wrapper replaces NextAuth's error redirect with a `302` to `/auth/error?reason=signup_closed`.
  - `linkAccount` runs right after `createUser` and is idempotent. The same provider account on the same user → it returns the existing row, without an INSERT. The same provider account on another user → it throws (an account never moves to another user). A new pair → it stores the access token encrypted and drops the refresh and id tokens.
- **A callback checks the session cookie before NextAuth runs.** On an OAuth callback NextAuth decodes the session cookie itself and links a new identity to the cookie's user, with no version check. So, for `/api/auth/callback/*`, the route wrapper first calls `prevalidateSessionCookie()` (`src/lib/auth/oauth-session-prevalidation.ts`). It reads the cookie the way Auth.js does: every cookie with the session-cookie prefix, the chunks joined in order. It decodes the token and compares its `sessionVersion` with the row's.
  - Valid → the context gets the linking session `{ userId, sessionVersion }`.
  - Revoked (undecodable, no version, no row, another version) → the wrapper forwards the request without the session cookies and logs `oauth_revoked_session_stripped`. The state, PKCE, CSRF and callback-url cookies stay. The response clears the stripped cookies, except a name it sets already. NextAuth handles the callback as if nobody were signed in: a new account under the first-account rule, or `signup_closed`.
  - A database error → `oauth_session_prevalidation_failed` in the log and a `302` to `/auth/error`. NextAuth does not run.
  - With a linking session, `linkAccount` locks the user row (`SELECT … FOR UPDATE`) and inserts the `Account` in the same transaction, only while `User.sessionVersion` is the captured one. Another version or no row → it marks `session_revoked`, and the wrapper redirects to `/auth/error?reason=session_revoked`. An account for another user than the linking session → it throws.
  - The token of a link takes the captured version (`signInSessionVersion`). A credential change that commits after the link changes the version, so that token closes at its first check. Any other OAuth sign-in takes the version of the row `getUserByAccount` read (one `user.findFirst` on the account): an unlink after that read closes the new session at its first check.
- `sessionCookieNames()` (`src/lib/auth/cookie-names.ts`) names the cookies from the instance URL (`AUTH_URL`, else `NEXT_PUBLIC_APP_URL`): `vibeaudit.session-token`, `vibeaudit.csrf-token`, `vibeaudit.callback-url`, the OAuth check cookies of a GitHub sign-in (`vibeaudit.pkce.code_verifier`, `vibeaudit.state`, `vibeaudit.nonce`), and the manifest state cookie `vibeaudit.github-app-state`. On https they all get the `__Host-` prefix, and `useSecureCookies` follows the same URL. The browser takes a `__Host-` cookie only from the exact host, with `Secure`, with `Path=/` and without `Domain`, so another host on the same domain cannot set it. The proxy accepts both forms of the session cookie: plain (http) and `__Host-` (https). It does not accept the old `__Secure-` name, so after the upgrade each browser signs in one time again.
- The `vibeaudit.last-signin-provider` cookie (180 days, readable by the page) drives the "Last used" badge on `/auth/login` and `/auth/register`.
- `DELETE /api/auth/connected-accounts/[provider]` refuses to remove the last sign-in method. A removed password or an unlinked GitHub account increments `User.sessionVersion` in the same write (one transaction for the unlink), so every session of the user closes, the current one included. The confirm dialog says so and names the method that still signs in; after a successful response the card calls `signOut` and goes to `/auth/login`. The other devices sign out at their next check (at most 5 minutes).
  - `applyCredentialChange()` (`src/lib/auth/credential-change.ts`) is the only code that writes `User.password` on an existing user or deletes an `Account`, and it increments `User.sessionVersion` in the same write. The CLI reset and the disconnect call it. `tests/unit/no-credential-writes.test.ts` scans `src/` and `scripts/` and fails on such a write anywhere else (`user.create` with a password and `account.update` for tokens stay allowed).
- **The session is bound to the user row** (the `jwt` callback in `src/lib/auth.ts`, `revalidateSessionToken` in `src/lib/auth/session-revalidation.ts`). Sign-in writes four claims: `role` and `isSuperAdmin` from the row, `sessionVersion` (a copy of `User.sessionVersion`) and `claimsCheckedAt` (the time of the check). A later read checks the row again when `claimsCheckedAt` is older than `SESSION_REVALIDATE_MS` (5 minutes, `src/lib/auth/session-constants.ts`), missing, or in the future. It reads `role`, `isSuperAdmin` and `sessionVersion`. No row, or another version: the session closes and the session route clears the cookie. Otherwise `role` and `isSuperAdmin` come from the row, and `claimsCheckedAt` moves to now. A removed right is gone in at most 5 minutes.
  - Only sign-in writes `sessionVersion`. A password sign-in takes the version of the row whose hash `authorize` checked. A read never adopts the version of the row, so a higher `User.sessionVersion` closes every session issued before it. A token without `sessionVersion` closes at its first read.
  - The `update` trigger is an ordinary read. The callback never reads the `session` payload, so `POST /api/auth/session` cannot change the claims.
  - A database error during the read keeps the session with `role: USER` and `isSuperAdmin: false`, for that read only, and logs `session_revalidation_failed`. `claimsCheckedAt` stays, so the next read tries again. A failed read at sign-in fails the sign-in: no session cookie.
  - `auth()` in a Server Component or an API route cannot write the cookie. While the cookie holds an old check time, each `auth()` makes one primary-key read on `users`. The next `GET /api/auth/session` writes the new claims.

---

## Data Flow

### Typical authenticated request

1. A `(dashboard)` page calls `POST /api/<resource>`.
2. The route handler runs the standard pipeline:
   1. `getAuthSession()` from `src/lib/api/helpers.ts` → `unauthorized()` if missing.
   2. `parseBody(req, ZodSchema)` → `badRequest()` on failure.
   3. A Prisma query scoped to `userId` with `where: { deletedAt: null }`. For a nested resource, verify that the parent (`Project`) belongs to the user before you touch the child.
   4. A response through `success(data)`, `paymentRequired(...)` or `serverError(err)`.
3. The client revalidates or refetches, and the UI updates.

### Audit run lifecycle (the long-running path)

The step-by-step trace with every status is in `docs/00_reference/RUN-LIFECYCLE.md`.

1. The user starts a run from a project page: `POST /api/projects/[id]/runs`. Before the click, the button fetches a pre-run estimate from `GET /api/projects/[id]/runs/estimate`. The first run shows a confirm dialog; later runs show the range on the button. `computeRunEstimate()` (`src/lib/usage/run-estimate.ts`) is the single source for both routes.
   The user can pick a branch for this run (`GET /api/projects/[id]/branches`). The branch belongs to the run (`AuditRun.branch`); the project keeps one main branch (`Project.branch`). The route checks a named branch on the source before it creates the run (`src/lib/repo/project-branches.ts`). A run on another branch gets `AuditRun.offMain = true`: it has its own report, and the project's grade, counts and score evolution skip it.
2. The route recomputes the estimate on the server and stores it on the new `AuditRun` (`estimatedCostUsd`, low/high, `estimatedTokens`, `estimateBasis`). `resolveLaunchGate()` (`src/lib/audit/launch-gate.ts`) resolves the engine, checks the BYOK key and enforces the instance-key cap. `derivePhase(...)` (`src/lib/audit/derive-phase.ts`) picks the first status: `PREPARING_CLONE`, `PREPARING_INDEX`, `PREPARING_PROMPTS` or `PENDING`. `enqueueForPhase(...)` hands the run to repo-clone, graph-index, prompt-generation or the `audit-runs` queue.
3. The worker (`scripts/worker.ts`) picks up the job:
   - `runAudit(...)` in `src/lib/audit/runner.ts` resolves the engine (the `audit.engine` app setting, see `docs/00_reference/ENGINES.md`), loads the prompt config per domain, and builds the context with `src/lib/audit/context-builder.ts`, plus the code graph when one exists.
   - The 16 domains run in 6 dependency-ordered phases (`DEFAULT_AUDIT_PHASES`). Inside a phase, domains run in parallel on the API engines and one after another on the CLI engines. Token use is recorded in `ApiUsage`.
   - While the domains run, a heartbeat (`src/lib/audit/run-heartbeat.ts`) bumps `audit_runs.updatedAt` on every tick and `lastProgressAt` when a domain completes. The watchdog reads `lastProgressAt` for this phase, so a wedged call cannot hide behind a live process.
   - `src/lib/audit/parser.ts` extracts the findings into `Finding` rows. `src/lib/audit/answer-integrity.ts` checks how the answer ended before the parse, and what the parser imported before the grade. An answer that the engine reports as interrupted, a report that does not prove its end, or a report that lost findings fails its domain with no grade, no LLM findings and no second call (ADR-47). `src/lib/audit/grade-calculator.ts` computes the per-domain and overall grades on `AuditResult` and `AuditRun`. If more than half of the domains fail, the run fails.
4. After parsing, the worker sets the status to `REFINING` and runs `refineAuditRun()` from `src/lib/audit/refinement/`: format, evidence, an LLM reviewer pass on weak-evidence and HIGH/CRITICAL findings, then dedupe, visibility and scoring. Failures are soft per rule and per finding. On an engine-level failure the run still completes, and readers fall back to the raw grades and findings. Refinement never rewrites the raw `description`, `suggestion` or `codeSnippet`. Secret redaction happens once, before the first DB write: `redactSecrets()` runs in `runDomain()` and `persistStaticFindingsForResult()`, so a cleartext secret never reaches Postgres. There is no read-time masking.
5. **Comparative runs only:** when `AuditRun.previousRunId` is set, the worker sets `RECONCILING` after refinement and runs `reconcileCrossRun()` from `src/lib/audit/lineage/`. See "Comparative rescan and finding lineage" below. Other runs skip this phase.
6. At the end, the run becomes `COMPLETED` or `FAILED`. `src/lib/notifications/send-run-email.ts` sends an email when the user's notification preferences allow it and email is configured. The email carries a note when refinement is `PARTIAL_FAILED` or `FAILED`.
7. If the run stalls, the **watchdog** recovers it. It scans every status in `ACTIVE_AUDIT_STATUSES`. `PREPARING_*` statuses use `WATCHDOG_PREPARING_STALE_MS` (10 min); the others use `WATCHDOG_STALE_MS` (60 min). For the progress-tracked phases the watchdog measures staleness on `lastProgressAt`; for `PREPARING_CLONE`, `PREPARING_INDEX` and `PENDING` it uses `updatedAt`. `requeueForPhase` routes recovery to the queue of the run's phase: repo-clone, graph-index or prompt-generation for those three `PREPARING_*` statuses, and the audit queue with `continueRun: true` for every other status. A successful enqueue advances `audit_runs.retryCount` conditionally. At the cap of 3 retries, a confirmed stale run fails if it has no waiting job.

The UI polls; there is no WebSocket. `GET /api/runs/[id]/status` is the light polling endpoint; `GET /api/runs/[id]` returns the full report, including `costSummary` (the real cost from `ApiUsage.costUsd`).

### Finding triage lifecycle

After a run completes, the user triages findings: `OPEN → RESOLVED → FIXED`. `RESOLVED` means "the user says it is ready to verify". `FIXED` means "VibeAudit re-checked and confirmed the fix", and it is a locked terminal state. `resolvedAt` is set on `RESOLVED` and on `FIXED`, and cleared when a finding reopens to `OPEN`.

The report-level bulk actions live in the completed-run header (`src/components/audit/bulk-finding-actions.tsx`), on top of `src/lib/findings/bulk-actions.ts`:

1. `GET /api/runs/[id]/findings/status-summary` — exact visible counts per status, plus the eligible counts for the two header actions.
2. `POST /api/runs/[id]/findings/mark-resolved` — atomically moves every visible `OPEN` finding of the report to `RESOLVED`. It ignores UI filters and never touches hidden, `FIXED` or accepted findings.
3. `POST /api/runs/[id]/rescan` — with no body, re-checks all visible `RESOLVED` findings, in internal batches of 10, with no hidden cap. A `FIXED` verdict locks the finding to `FIXED`; every other verdict reopens it to `OPEN`. A check that fails (CLI error, timeout, unreadable answer) gives no verdict: the finding keeps its status, `sourceMetadata.recheck` records the cause with `failed: true`, and the response counts it under `failed`. The DB writes happen in one transaction. With `findingIds`, it re-checks single rows and skips `FIXED` ones. It reads the branch of the run, not the project's (`branchOfRun` in `src/lib/audit/run-branch.ts`, shared with the runner and the single-domain re-audit). On a GitHub project it first fetches that branch (`fetchLatestForProject` in `src/lib/github/fetch-project.ts`, shared with the runner). The fetch moves the project's one clone, so the route refuses while a run or a single-domain re-audit of the project is active, and when Redis cannot tell (`readAuditOneLockStrict`; the display read `readAuditOneLock` fails open). The per-run re-check lock is renewed while the fetch and the check work (`startRecheckLockRenewal` in `src/lib/audit/recheck-lock.ts`). A lost lock stops them before a finding changes. The route also holds the project lock on both source types while it uses the working copy. Another re-check or audit cannot change that copy during the check.

The re-check runs synchronously: the UI shows a loading state, then a summary.

### Comparative rescan and finding lineage

A run is comparative only when `POST /api/projects/[id]/runs` sets `comparative: true` and a previous COMPLETED run of the same branch exists. The route then links `AuditRun.previousRunId` to the latest one (`findComparativeBaseline()` in `src/lib/audit/run-baseline.ts`), which adds the `RECONCILING` phase. A default run is standalone (`previousRunId: null`, no reconcile).

`reconcileCrossRun(runId)` (`src/lib/audit/lineage/reconcile.ts`) is idempotent on `AuditRun.reconciledAt`. It re-checks the previous run's visible non-terminal findings on the current code (`rescanFindings` → FIXED / STILL_PRESENT). Then it merges them with the fresh scan by **lineage key**: `sha256(domain | normPath | normalizeTitle)`, with no line number (`src/lib/audit/lineage/key.ts`). Matching is hybrid. A deterministic key match runs first (`src/lib/audit/lineage/match.ts`). A semantic LLM pass then runs on the residual only (`src/lib/audit/lineage/match-semantic.ts`). That pass is cached in Redis and bounded by `AUDIT_RECONCILE_MATCH_BUDGET_USD` (default `0.25`); over budget, the residual counts as NEW and the count is logged. The semantic pass goes through `sendQualityPrompt`, so it follows the run's engine.

**Copy-forward model:** run N stays self-contained. Carried-over (still present) and resolved findings of the previous run are copied into the matching-domain `AuditResult` of run N, with the original wording and a dedicated `copy:` fingerprint derived from the destination result ID and `carriedFromFindingId`. They carry `Finding.lineageStatus` (`NEW | CARRIED_OVER | RESOLVED`) and a denormalized `firstSeenAt` and `occurrenceCount`. `FindingLineage` tracks each lineage key per project. Only **visible** fresh findings take part: output that refinement hid never becomes NEW and never matches. A re-emission that inherits a false-positive or accepted-risk mark stays visible for triage, with `markMovedFromId` pointing to the previous finding. The move requires an open destination and matching stored paths (or a matching category when both paths are absent). After the merge, `src/lib/audit/lineage/reconcile-scoring.ts` re-scores the affected domains on visible `OPEN` and `RESOLVED` statuses at the highest effective severity of each carry-over group, so a carry-over cannot produce a falsely good grade. A failure sets `failedPhase = RECONCILE`. The run page shows the comparative summary tiles (Resolved / Still present / New) from `comparisonSummary`; the findings themselves sit in the per-domain lists, tiered and with age badges.

`FindingStatus` has no `ACCEPTED` value; the accepted status is `ACCEPTED_RISK`.

### Row-level finding ordering

Per-domain finding lists group rows into three visual tiers: **Active** (sorted by severity) → **Accepted risk** (dimmed, expandable) → **Resolved / Fixed** (dimmed, at the bottom, excluded from grades). A row's tier is a pure function of two `Finding` columns, computed by `tierOf()` in `src/lib/findings/tiers.ts`. It is the single source; **never re-implement tiering inline**. Both finding stacks import it: the legacy `FindingList` / `FindingCard` (`src/components/findings/`) and the redesign `DomainFindingsGroup` / `FindingRow`.

Precedence: `lineageStatus === "RESOLVED"` → Resolved (tag "Resolved"); else `status === "FIXED"` → Resolved (tag "Fixed"); else `status === "ACCEPTED_RISK"` → Accepted; else Active. `groupIntoTiers()` is a **stable** partition: Active is not re-sorted by lineage, because a still-present Critical is as urgent as a new one. This is pure presentation: no schema, no endpoint, no DB `orderBy`. The Prisma enum order is not the tier order, and the tier depends on two columns. A domain with no active findings shows `src/components/findings/empty-active-notice.tsx`.

---

## Usage, Caps and BYOK

There are no plans and no billing. Cost control has two parts:

- **The instance key.** Runs on the API engines use the key from the instance env: `ANTHROPIC_API_KEY` for `claude_api` and `claude_sdk` (unless the project uses BYOK), `OPENROUTER_API_KEY` for `openrouter` (always). A project can have a 30-day spend cap (`Project.monthlyUsdCap`, plus an optional `capOverrideUsd` with an expiry). The cap is null by default, so a new project is uncapped unless the operator sets `DEFAULT_PROJECT_CAP_USD`. `assertWithinCap()` (`src/lib/usage/enforce.ts`) blocks a launch whose projected spend exceeds the cap, with `402 CAP_EXCEEDED`. The owner of the project sets and changes its cap, so the cap is the owner's budget, not a limit of the instance. The CLI engines record `costUsd: 0`, so they never count toward it.
- **BYOK.** A project with `useByok = true` runs `claude_api` and `claude_sdk` on the user's own Anthropic key. The key is stored encrypted on `User` (`src/lib/crypto/anthropic-key-encryption.ts`) and resolved by `src/lib/audit/anthropic-key.ts`. Launch needs only a saved key that passes `checkByokKeyPreflight()`. BYOK runs are not capped. They show a notional cost, recomputed from real tokens.

CLI engines (`claude_cli`, `codex_cli`) run on the account the CLI is logged in to. They need no API key and are never capped. `codex_cli` records tokens and duration but no dollar cost.

`src/lib/usage/pricing.ts` (rates and `estimateCost`) is server-only. Clients get finished numbers through routes and props. Client-safe formatters live in `src/lib/usage/format.ts`. Keep a single pricing table.

The rules and their invariant tests: `docs/00_reference/BUSINESS_RULES.md`.

---

## Background Jobs

All jobs run in **one worker process** (`scripts/worker.ts`). There is no separate scheduler. `npm run dev` starts the worker next to Next.js; `npm run worker:dev` starts it alone.

| Queue (BullMQ name) | Trigger | Purpose | Owner |
|---------------------|---------|---------|-------|
| `audit-runs` | `POST /api/projects/[id]/runs`, watchdog re-queue | Run an audit end to end (16 domain prompts, refinement, reconcile). | `src/lib/queue/audit-queue.ts`, `src/lib/queue/audit-worker.ts` → `src/lib/audit/runner.ts` |
| `prompt-generation` | every run's `PREPARING_PROMPTS` (after the clone or the graph index), watchdog re-queue, the auto-start chain | Generate stack-specific prompt overrides per (project, audit prompt) pair. | `src/lib/queue/prompt-generation-queue.ts`, `src/lib/queue/prompt-generation-worker.ts` → `src/lib/audit/prompt-generator.ts` |
| `repo-clone` | `POST /api/projects/[id]/clone`, every run's `PREPARING_CLONE`, the auto-start chain | Shallow-clone a GitHub repo into the worker filesystem, or refresh a filesystem project's working copy. | `src/lib/queue/repo-clone-queue.ts`, `src/lib/queue/repo-clone-worker.ts` |
| `graph-index` | After a clone, or on demand | Index code symbols for richer audit context. Status lives on `GraphIndexRun`. | `src/lib/queue/graph-index-queue.ts`, `src/lib/queue/graph-index-worker.ts` → `src/lib/audit/graph/` |
| `watchdog` | Repeating job every 5 min | Scan active runs, confirm staleness with a Redis snapshot (TTL = 3 scans), recover through `requeueForPhase`. 10-min window for `PREPARING_*`, 60-min window for the rest. Fail after 3 retries. | `src/lib/queue/watchdog-queue.ts`, `src/lib/queue/watchdog-worker.ts` |
| `retention` | Repeating job once a day | Technical sweeps (old clone dirs, `toolCallsJson`, `webhook_deliveries`) and the usage dead-letter drain. Run history is never swept. | `src/lib/queue/retention-queue.ts`, `src/lib/queue/retention-worker.ts` → `src/lib/retention/` |

Shared timings live in `src/lib/watchdog-constants.ts`: `WATCHDOG_SCAN_INTERVAL_MS` = 5 min, `WATCHDOG_PREPARING_STALE_MS` = 10 min, `WATCHDOG_STALE_MS` = 60 min, `WATCHDOG_SNAPSHOT_TTL_SECONDS` = 3 scans, `WATCHDOG_MAX_RETRIES` = 3, `AUDIT_DOMAIN_TIMEOUT_MS` = 45 min, `RETENTION_INTERVAL_MS` = 24 h. A heartbeat interval must stay below the stale window of its phase.

Every job carries `__sig`, an HMAC over `{ queue, name, data }` (`src/lib/queue/signing.ts`, ADR-21). A worker reads its data through `readSignedJobData`. Every other reader of job data checks `isTrustedJob` first: the dead-letter handler, `hasPendingJobForRun`, the cancel sweep (`removeQueuedJobsForRun`) and `leaveIndexingAtRest`. A new queue or a new reader uses the same functions. Production refuses `QUEUE_SIGNING_ENFORCE` set off or blank, and an example `AUTH_SECRET` (ADR-22). The upgrade window is in SELF-HOSTING → Signed queue jobs.

> There is no cron daemon and no scheduled report. The only emails are the per-run notifications, the source-disconnect email and the auto-start failure email.

### Project ownership

`acquireProjectLock` in `src/lib/queue/project-lock.ts` takes a PostgreSQL session advisory lock in namespace `15_002` before the audit worker takes its run lock. A busy request gets HTTP 409. Workers defer the job by 30 seconds without consuming an attempt. Clone and graph jobs also check for another run or a single-domain reservation under the lock. Project deletion can still cancel an active run. Queue cleanup starts only after the delete commits.

All changes to clone, graph and prompt-generation state use the session's single-connection Prisma client. A second connection is refused, so a dropped session cannot resume writing after ownership changes. A cancellation or a failure write that rolls back is handled before release. The failed listener has no permission to replay those writes.

On the shared clone volume an empty SQLite file under `.locks/` provides a second lock for the checkout. `src/lib/queue/checkout-lock.ts` uses Node's built-in SQLite in both Docker images, even when graph indexing is off. Older Node installations without the built-in module use the local `better-sqlite3` binding. The lock stays held while a worker whose PostgreSQL session died stops its child processes. The files must remain in place so contenders lock the same inode. Process exit releases the file lock. Container init reaps orphaned children. The worker waits for the whole process group to exit before it lets another operation use the checkout.

### Auto-start chain (project create → first audit)

`POST /api/projects` with `autoStartFirstAudit: true` creates the `Project` and the first `AuditRun` in one transaction. The run starts in the phase that matches the source: `PREPARING_CLONE` for a GitHub repo and for every filesystem repo (its working copy is built in that phase), otherwise `PREPARING_INDEX` when the graph is on, or `PREPARING_PROMPTS`. After the commit, the route calls `enqueueForPhase` (`src/lib/queue/enqueue-for-phase.ts`). Each worker enqueues its successor; there is no orchestrator queue. If the enqueue fails after the commit, the run is marked `FAILED` with the matching `failedPhase` and the error, so the user sees a real run row and can retry. A failure in a later worker (clone, graph, prompt generation) marks the run `FAILED` and sets `failedPhase`. Auto-start failure emails (`src/lib/notifications/send-auto-start-failed-email.ts`) fire only for technical failures, never for blockers the user controls (cap, BYOK key).

### Code graph store

The `graph-index` worker and `ensureGraphFresh` (`src/lib/audit/graph/fresh.ts`) write a project's code graph to a store outside the repository. The store path comes from the project id only (`getGraphStoreDir` in `src/lib/audit/graph/paths.ts`), never from the repository path. So a file in the audited repo, for example a committed `.audit-graph` symlink, cannot move a graph write onto another project's store.

```
<CLONE_BASE_DIR>/
├── <projectId>/                 # GitHub clone
├── fs/<projectId>/              # filesystem working copy
└── graphs/<projectId>/          # code graph store
    ├── graph.sqlite             # the graph the audit reads (meta key indexed_sha)
    └── crg/                     # CRG_DATA_DIR of code-review-graph
```

- **Rule: a missing store means a full index.** `isGraphStoreCurrent(projectId, lastIndexedSha)` (`src/lib/audit/graph/sqlite.ts`) is true only when `graph.sqlite` exists and its `indexed_sha` equals `Project.lastIndexedSha`. A missing store, a store with no `indexed_sha` and a store whose `indexed_sha` differs from `lastIndexedSha` all get a full index (`incremental: false`, `prevSha: null`). Only a current store gets an incremental index from `lastIndexedSha`, and only a current store at HEAD reads as fresh. An unreadable store reads as missing, with a warning in the log.
- **Readers:** every reader opens the store by project id: the audit context (`src/lib/audit/graph/context.ts`), the `query_graph` tool of the audit run (`src/lib/audit/runner.ts`), the re-check (`src/app/api/runs/[id]/rescan/route.ts`), the cross-run reconcile (`src/lib/audit/lineage/reconcile.ts`), and the checklist compile and run (`src/lib/checklist/compile/compile.ts`, `src/lib/checklist/run/prepare.ts`). A project with no store gets no graph context. A run with no graph (indexing off, the graph skipped) hands its checklist no store path, so a store left on disk never drives a count.
- **Retention:** `sweepCloneDirs` deletes the store together with the GitHub clone or the filesystem working copy of an idle project. The next run indexes the graph in full. A store that fails to delete is logged and the sweep continues.
- **Rollback:** code from before the store reads the graph at `<repo>/.audit-graph/` and indexes incrementally from `Project.lastIndexedSha`. After a rollback, set `Project.lastIndexedSha = null` for every project with a graph, so the old code indexes each one in full. A narrower set misses a project whose copy or clone was rebuilt after the deploy without a successful index: the rebuild removed its in-repo `.audit-graph/`, and an incremental index from the old `lastIndexedSha` would read an empty or partial graph. The `<CLONE_BASE_DIR>/graphs/` dir stays on disk, orphaned; delete it by hand.

---

## GitHub Source Integration

VibeAudit reads code from three sources, all through one credential shim:

| `Project.repoType` | Credential source | Setup |
|--------------------|-------------------|-------|
| `filesystem` | none | The user gives an absolute path. Nothing reads or writes it except to build a working copy (see below). |
| `github_pat` | `User.githubTokenEncrypted` | A personal access token, encrypted with `src/lib/crypto/token-encryption.ts`. |
| `github_app` | Installation token from the instance's GitHub App | Per-repo permissions; webhook-driven lifecycle. |

`getCredentialForProject(projectId)` in `src/lib/github/credentials.ts` returns a discriminated union (`fs | pat | app | disconnected`). Every worker and route that needs a credential goes through it. Do not branch on `repoType` by hand; use `isGithubRepoType()` from `src/lib/schemas/project.ts`.

### Filesystem working copy

A filesystem project's source may be a read-only mount (for example a self-hosted container that mounts the code `:ro`). So the app never checks out a branch in it and never points a CLI at it. Every consumer works on a writable copy at `<CLONE_BASE_DIR>/fs/<projectId>` instead (`src/lib/repo/fs-working-copy.ts`). `resolveLocalPath(project)` returns that path for filesystem projects, so the runner, graph, reconcile, checklist and prompt-generation code need no filesystem branch.

- **Git source** (`<source>/.git` exists): the first copy is `git clone --no-hardlinks --single-branch --branch <branch>` of the source into a temp dir, renamed into place. Cancelable refreshes build another temporary copy so an interruption preserves the old one. A refresh without an abort signal can use `fetch origin <branch>`, `reset --hard FETCH_HEAD` and `clean -ffdx` in place. The audit sees the committed state of the run's branch, whatever the source has checked out or left uncommitted. git runs with `-c safe.directory=<source>`, because a mount owned by another uid is "dubious" to git.
- **Non-git source:** a recursive copy without `node_modules/` and `.git/`, built in a temp dir, then swapped in. Nothing of the old copy moves into the new one.
- **No graph in the copy:** the code graph lives in its own store (see [Code graph store](#code-graph-store)), so a refresh deletes nothing the graph needs. A `.audit-graph/` dir in the copy is ordinary repository content.
- **When:** every run goes through `PREPARING_CLONE` (`derivePhase`, `deriveAutoStartContext`). The `repo-clone` worker calls `materializeFsWorkingCopy` (refresh) and continues on the normal post-clone chain. A re-check (`runs/[id]/rescan`) and a single-domain re-audit (`runSingleDomain`) also refresh, every time: they must read the source as it is now. `detect-phases`, `prompt-configs/generate-one` and the admin refinement re-run call `ensureFsWorkingCopy`, which refreshes only a copy that is missing or on another branch. A re-check of a git source answers with a `notice`: it read the last commit, so an uncommitted fix comes back still present.
- **Deadline:** a copy stops after `FS_WORKING_COPY_DEADLINE_MS` (9 min, `src/lib/watchdog-constants.ts`), below the 10-min `PREPARING_*` watchdog window, like the GitHub clone. A copy that ends after the deadline is not swapped in, even when its last step started in time. A free-space check runs before the copy. Every copy, a git refresh included, first removes the temp dirs that a crashed copy of the project left behind.
- **Checkout ownership.** The project lock covers a worker step or a web action that uses the copy. The run slot and single-domain reservation protect the gaps between steps. Retention checks eligibility again under the same lock. See [Project ownership](#project-ownership).
- **Failures, no fallback:** `FsWorkingCopyError` carries `branch_not_found`, `source_unreadable`, `copy_failed` or `disk_full`. In the worker the run goes `FAILED` with `failedPhase: "CLONE"` and `Project.repoCloneError` = the code; a route answers `400` with the code, with a public message that names no server path. `buildContext` throws when the branch checkout fails in a git working copy (it used to fall back to the current branch), with a message that names no server path and no git output, and skips the checkout in a non-git copy. A GitHub clone keeps the fallback to the current branch, with a warning in the log: it is single-branch, and a branch changed later does not re-clone it.
- **Retention:** `sweepCloneDirs` deletes the working copy of an idle filesystem project, like a GitHub clone. The next run rebuilds it. The source is never touched.

### GitHub App

- **One App** serves both GitHub sign-in and installation-based repo access.
- **Env:** `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_WEBHOOK_SECRET` and `GITHUB_APP_PRIVATE_KEY_BASE64` are all-or-nothing. A partial set makes `validateEnv()` throw at boot. With none set, `isGithubAppEnabled()` returns false and the UI offers only PAT and filesystem sources. The private key is base64-wrapped to avoid multi-line `.env` parsing problems.
- **Webhook:** `POST /api/webhooks/github`, verified with HMAC SHA-256 and idempotent on `X-GitHub-Delivery` through the `WebhookDelivery` table. Handled events: `installation` and `installation_repositories`. `push` and `pull_request` have no handler; the route answers `200 { ok: true, ignored: true }` before it writes a `WebhookDelivery` row (`IGNORED_EVENTS` in the route). You can unsubscribe the App from those two events.
- **Installation tokens** (ADR-04, `src/lib/github/app-client.ts`): each token request names the smallest (repository, permission) pair the call needs. A call on one repository (credentials for clone, fetch and ls-remote, the branch list of a repository, the access check of a project) gets a token for that repository id with `contents: read`. A call on the whole installation (the access check of a new source, the repository size before a clone) gets `metadata: read` and no repository filter. No call gets the default token on every repository. The cache holds one token per scope for 50 min (GitHub issues 60-min tokens), at `gh:install:{id}:g{gen}:repo:{repoId}:token` for a repository and `gh:install:{id}:g{gen}:token` for the installation. The value is encrypted with AES-256-GCM, under a key that HKDF derives from `AUTH_SECRET` with its own salt and info (`src/lib/crypto/installation-token-encryption.ts`). A value that does not decrypt (a new `AUTH_SECRET`, an old plaintext entry) is a cache miss. Invalidation (`invalidateInstallationToken`: the webhook, a 401) runs `INCR gh:install:{id}:gen`: the next call reads the keys of the new generation, and the old keys expire on their TTL, with no `SCAN`. A cache miss calls `POST /app/installations/{id}/access_tokens` behind a single-flight lock per scope (`<cache key>:lock`). GitHub refuses a repository token with a 404 (an unknown or deleted installation) or a 422 (a repository the installation does not reach): `SourceDisconnectedError`, and `getCredentialForProject` returns `disconnected` with `github_access_lost`, the code the access check gives for the same refusal. A `github_app` project with no stored repository id gets `github_repo_changed` from both. When Redis is down, the client logs a warning and fetches a fresh token without the cache; it never fails hard.
- **Owner** (ADR-14): an installation has one fixed owner, the first user who claims it in the callback with proof from their own GitHub user token. Nothing rewrites `GithubInstallation.userId` after that; `installation.created` no longer claims. A project on another user's installation is disconnected with `INSTALLATION_NOT_OWNED`.
- **Access check** (ADR-15): `checkProjectGithubAccess` / `checkCandidateGithubAccess` (`src/lib/github/repo-access.ts`). The user token and the installation token both read `GET /repos/{owner}/{repo}` and must return the same repository id; the id comes from GitHub, never from the client or the cache. It runs on create, Change source, launch (`resolveLaunchGate`: runs, audit-one, generate-one), re-check and manual clone. It fails closed: a GitHub outage answers 503 `github_unavailable`. Phases with no user (watchdog, workers) do not check the user; credentials check the installation owner and the clone checks the repository id.
- **User token** (ADR-16): the GitHub `Account` tokens are stored encrypted and refreshed automatically under a Postgres advisory lock per `Account` (`src/lib/github/user-token.ts`). One GitHub account per user. A failed refresh answers `github_reauth_required`.
- **Deadline:** every GitHub call goes through `createGithubFetch` (`src/lib/github/fetch-deadline.ts`): a fresh 15 s deadline for each request, page and retry, body read included.
- **Disconnect cascade:** `installation.deleted` and `installation_repositories.removed` set `Project.disconnectedAt` and `Project.disconnectReason` (`INSTALLATION_REMOVED`, `REPO_REMOVED`, or `INSTALLATION_NOT_OWNED` from the upgrade backfill). Workers and the `audit-runs` queue refuse to start runs on a disconnected project. The user gets one email per disconnect event with the affected project names (preference `emailOnSourceDisconnected`, default `true`).
- **Lazy reconciliation:** `GET /api/integrations/github/installations` re-syncs from GitHub when the database has no installation rows for the user. `POST /api/integrations/github/installations/sync` re-syncs on demand. There is no background reconcile job. The repository list is cached on the installation row and filled only from the owner's user token. It serves display; acceptance is the live access check.

---

## Checklist Engine

`src/lib/checklist/` holds a compiled-checklist mode. A checklist turns a domain's audit into fixed, versioned checks: Opengrep rules plus judged questions. It lives in the `CheckCatalogEntry`, `ChecklistVersion`, `ChecklistItem`, `ChecklistRun` and `CheckResult` models, among others.

- `scripts/checklist/compile.ts` compiles a checklist for a repo from the catalog and can save it as a DRAFT version (see `scripts/README.md`). `scripts/checklist/install-opengrep.sh` installs the pinned Opengrep binary.
- `AuditRun.compiledDomains` lists the domains that run on the project's approved checklist. The default is empty: every domain runs the open audit. When it is set, `runAudit` evaluates those domains through `prepareChecklistRun` and `runCompiledDomain`, and mirrors the check results as findings.
- The run statuses `PREPARING_CHECKLIST` and `AWAITING_CHECKLIST_APPROVAL` exist for this mode. The watchdog covers `PREPARING_CHECKLIST`. `AWAITING_CHECKLIST_APPROVAL` is left alone on purpose, because approval can take days; it still holds the project's run slot.

---

## Deployment Topology

### Local dev

- Docker Compose: Postgres 17 (`vibeaudit-oss-db`) on `127.0.0.1:5448` and Redis 7 (`vibeaudit-oss-redis`) on `127.0.0.1:6382`. The host ports come from `docker-compose.override.yml`; the base `docker-compose.yml` publishes none.
- The volumes are **external** (`vibeaudit-oss_data`, `vibeaudit-oss_redis`). Create them once with `docker volume create` before `docker compose up`.
- `npm run dev` starts the Next.js dev server on `localhost:3135` and the worker. `npm run dev:next` and `npm run worker:dev` start one of them.
- DB GUI: `npm run db:studio` (Prisma Studio).
- Health: `GET /api/health` is a liveness probe; `GET /api/health?ready=1` also checks Postgres and Redis.

### Containers

`Dockerfile` has a `migrator` stage (migrations + seed) and a `runtime-base` stage with git, ripgrep and the two pinned audit CLIs (`claude`, `codex`). The `runner` stage (web image) and the `worker` stage (worker image, with Opengrep) build on `runtime-base`. `docker-compose.prod.yml` is standalone: it only `include`s `docker-compose.prod.services.yml` (`db`, `redis`, `migrate`, `web`, `worker`) with the generated env file, and never layers on the dev `docker-compose.yml`. Every service sits on an `internal` network with no route out; `web` and `worker` are also on `egress`, for the LLM providers and GitHub. Only the web port is published, on `127.0.0.1` by default. The compose project name is fixed (`name: vibeaudit-selfhost`), and so are the volume defaults (`vibeaudit-selfhost_data`, `_redis`): the dev stack uses `vibeaudit-oss`, so a prod stack on a dev machine never adopts the dev containers or mounts their volumes. Redis requires a password (`--requirepass`) and runs without TLS by default, because it is reachable only on that network. The web and worker containers share one env file and the CLI login volumes. Setup and operations: [SELF-HOSTING.md](./SELF-HOSTING.md).

---

## Key Architectural Decisions

### `AuditRun.retryCount` owns watchdog retries

Watchdog recoveries are counted on `AuditRun.retryCount`, not on BullMQ job attempts. BullMQ attempts belong to a single job and reset across re-queues and worker restarts; the run row survives both. With the counter on `AuditRun`, `src/lib/queue/watchdog-worker.ts` enforces the 3-retry cap across restarts and phase-specific re-queues.

### Docker volumes use explicit external names

The Postgres and Redis volumes are external, with fixed names: `vibeaudit-oss_data` and `vibeaudit-oss_redis`. Otherwise Docker Compose derives volume names from the working directory, and a renamed folder would silently get fresh, empty volumes. The cost: you create the volumes once by hand, and `docker compose down -v` does not delete them.

### `audit.engine` is a DB-backed setting

The audit engine lives in `AppSetting` under the key `audit.engine`, not only in an env var. A super-admin can switch between the API, SDK, Claude CLI, Codex CLI and OpenRouter engines without a redeploy. The runner reads the stored value at audit time. Per-run super-admin overrides go through the same normalization and validation in `src/lib/audit/backend.ts`.

### `userId` scoping stays in a single-user app

The app serves one account, but every table that belongs to a user keeps its `userId`, and every query stays scoped. Removing the scoping would be a risky rewrite with no gain.

---

## Known Constraints & Gotchas

- **Next.js 16 is not your training data.** Per `AGENTS.md`: read `node_modules/next/dist/docs/` before you write routing, proxy or API code. Request interception lives in `src/proxy.ts`.
- **Prisma 7 with `@prisma/adapter-pg`.** The config is `prisma.config.ts` at the repo root. The client output is `src/generated/prisma` (gitignored).
- **`retryCount` on `AuditRun`, not BullMQ attempts.** Queue attempts reset on a worker restart; watchdog counters must survive restarts.
- **External volumes.** `vibeaudit-oss_data` and `vibeaudit-oss_redis` must exist before `docker compose up`, or Compose fails.
- **Heartbeat ⇄ watchdog coupling.** If you change `WATCHDOG_STALE_MS` or a heartbeat cadence, change the other to match in `src/lib/watchdog-constants.ts`. `AUDIT_DOMAIN_TIMEOUT_MS` must stay below `WATCHDOG_STALE_MS` (`tests/unit/lib/watchdog-constants.test.ts` guards it). A heartbeat that cannot report progress makes every tick count as progress; pass `getProgress` when the phase has a counter.
- **Logging discipline.** Never `console.log` in app code. Use `log.info`, `log.apiCall`, `log.auth` and `log.error` from `@/lib/logger`. Tests are the only exception.
- **Soft deletes everywhere.** Every business entity has `deletedAt`. Every read must filter `where: { deletedAt: null }`. Hard deletes are forbidden.
- **Multi-tenant scoping.** Every API route scopes by `userId`. A nested-resource handler must verify that the user owns the parent (usually `Project`) before it touches children.
- **Auto-start kill switch.** `AUDIT_AUTO_START_ENABLED` (default `true`) is checked by `POST /api/projects`. When it is `false`, every new project is created without auto-start, whatever the client sends. Use it when you ship a change to the chain (clone → index → prompt generation → audit).
- **Auto-start handoff coupling.** Each worker in the auto-start chain enqueues the next one; there is no orchestrator. When you change the chain, mirror the handoff in *both* branches of repo-clone (graph indexing on and off) and in the graph-index worker's `READY` / `READY_NO_GRAPH` paths. Otherwise the chain stops silently.
- **FIXED lock.** `FindingStatus.FIXED` is a locked terminal state. Every code path that can change `Finding.status` must refuse `FIXED` rows. `PATCH /api/findings/[id]` rejects updates while the status is `FIXED`. The bulk re-check filters with `status: { not: FIXED }` (explicit mode) or on the expected `RESOLVED` status (report mode). A disabled UI control is not enough; the guard is on the server.
- **Refinement raw immutability.** `Finding.description`, `Finding.suggestion`, `Finding.codeSnippet` and `AuditResult.markdownRaw` belong to the auditor; `src/lib/audit/refinement/` never rewrites them. The one exception is secrets, redacted in place at the write boundary by `redactSecrets()` (`src/lib/audit/secret-redaction.ts`) in `runDomain()` and `persistStaticFindingsForResult()`. Refined output lives in parallel columns (`markdownRefined`, `gradeRefined`, `scoreRefined`, `overallGradeRefined`) and in the per-finding `qualityStatus` and `visibleInReport`. When `AuditRefinementRun.status = FAILED`, readers serve the raw columns; secrets stay redacted either way.
- **Secret redaction limits.** `redactSecrets()` runs in linear time, so one file in the audited repo cannot block the worker. Its env-assignment pattern accepts at most 128 name characters on each side of the keyword; its connection-string pattern accepts a scheme of at most 32 letters and a userinfo (user and password) of at most 512 characters. Past a limit the value is not redacted. The limits count the text as written: every pattern, the logger's email and Bearer patterns included, runs on the original text, and the masks apply in one pass. A cut at a character position comes only after redaction (`redactThenCap()`), so a secret on the cut never stays half in cleartext. Static-analyzer evidence is capped at 8 000 characters, after redaction. The logger is the one exception: it cuts a value over 256 000 characters before redaction, on the last whitespace of the window.
- **Cost math is server-only.** See "Usage, Caps and BYOK". `computeRunEstimate()` is the single source of the pre-run estimate; the create route ignores client-sent estimates. `codex_cli` carries no `$` anywhere.

---

## Related Docs

- [CLAUDE.md](./CLAUDE.md) — project rules and quick reference
- [docs/00_reference/API.md](./docs/00_reference/API.md) — caller-facing API contract
- [docs/00_reference/ENGINES.md](./docs/00_reference/ENGINES.md) — audit engines and their credentials
- [docs/00_reference/RUN-LIFECYCLE.md](./docs/00_reference/RUN-LIFECYCLE.md) — run statuses and recovery
- [docs/00_reference/BUSINESS_RULES.md](./docs/00_reference/BUSINESS_RULES.md) — caps, BYOK, admin privileges
- [docs/00_reference/GLOSSARY.md](./docs/00_reference/GLOSSARY.md) — terms
- [docs/00_reference/MIGRATION-CONVENTIONS.md](./docs/00_reference/MIGRATION-CONVENTIONS.md) — how to write a migration
- [scripts/README.md](./scripts/README.md) — operational scripts

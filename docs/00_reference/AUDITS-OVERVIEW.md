# VibeAudit — Audits Overview

> A plain-language summary of what each audit checks. The prompts themselves live in `prisma/seed.ts`; keep this page in sync when you change them.

> **Voice:** see `BRAND-VOICE.md` — a doctor, not a bouncer; specific; no decorative emoji.

> **Count:** 16 audits, matching `prisma/seed.ts`.

---

## 1. Security Audit

> **The kind of bugs that end up on Hacker News.**

From auth bypass to SQL injection, we look for the vulnerabilities that actually ship to production. Context-aware — if you're on Next.js 16 with App Router, we know what to check there specifically.

**What we look for:**
- Authentication, sessions, password hashing (JWT, OAuth, bcrypt/argon2)
- Multi-tenant isolation — data leaking between users or orgs
- Injection: SQL, NoSQL, command, XSS, template, path traversal
- IDOR and missing auth on API endpoints
- Hardcoded secrets, API keys, tokens in code
- CORS, rate limiting, security headers (CSP, HSTS)
- Sensitive data in logs and error responses

---

## 2. Architecture Review

> **A senior architect's read on your codebase. Tells you where it'll break in 6 months.**

Looks at how your code is shaped — separation of concerns, module boundaries, design patterns. Catches god classes, tight coupling, and the kind of decisions that age badly.

**What we look for:**
- Business logic leaking into UI or API route handlers
- Module coupling and circular dependencies
- API design consistency (REST conventions, response shapes)
- SOLID violations and known anti-patterns
- God classes, files over 1000 lines
- State management appropriateness (frontend)
- Missing or misused design patterns

---

## 3. Performance Analysis

> **Finds what'll be slow at scale, before your users do.**

Bottlenecks, inefficiencies, optimization opportunities. From N+1 queries to bundle size, from missing indexes to memory leaks.

**What we look for:**
- Database: N+1 queries, missing indexes, unbounded `findMany`
- Frontend: bundle size, unnecessary re-renders, missing virtualization
- API: over-fetching, waterfall requests, missing cache headers
- Caching strategy at every layer (CDN, in-memory, query cache)
- Memory leaks and event-loop blocking operations
- Pagination on large datasets
- Parallelizable async operations (sequential `await`s)

---

## 4. Testing Coverage Review

> **Tells you what's not tested — and which tests are lying to you.**

Coverage matters less than test quality. We flag tests that pass but don't actually test anything, plus the critical paths nobody covered.

**What we look for:**
- Coverage on business logic, error paths, edge cases
- Brittle tests tied to implementation details
- Over-mocked tests that miss real integration issues
- Flaky and non-deterministic tests
- Test isolation and shared-state problems
- CI integration — tests actually running on every push
- Missing contract, accessibility, or load tests

---

## 5. Business Rules Audit

> **Verifies your business logic actually does what you think it does.**

Type validation isn't business validation. We check that domain rules are enforced consistently, state machines can't be skipped, and edge cases don't slip through.

**What we look for:**
- Validation completeness — semantic, not just type
- Cross-field and cross-record validation rules
- State machine transitions enforced (no skipped states)
- Multi-tenant data scoping correctness
- Calculation accuracy (rounding, currency, dates, timezones)
- Concurrent modification handling (optimistic locking, races)
- Edge cases: nulls, zeros, empty arrays, partial failures

---

## 6. Dependencies Analysis

> **Audits your supply chain — including the parts you forgot you imported.**

Direct deps, transitive deps, license risks, abandonware. Plus the dev dependencies that affect your build output.

**What we look for:**
- Known CVEs in production and dev dependencies
- Major versions behind on critical packages
- Deprecated packages and EOL runtimes (Node, etc.)
- License compatibility (GPL in commercial products)
- Unused dependencies still installed
- Duplicate functionality (lodash + underscore territory)
- Lock file integrity and version pinning strategy

---

## 7. DevOps & Deployment Review

> **Your pipeline, infra, and secrets — read by an SRE.**

How code gets to production, who can ship it, what's logged, and what happens if Friday's deploy fails.

**What we look for:**
- CI/CD pipeline completeness (build, test, lint, deploy)
- Secrets management — no commits, rotation, no Docker leaks
- Docker hardening (non-root, multi-stage, pinned tags)
- Environment parity (dev ≠ prod problems)
- Health checks and structured logging in place
- Rollback procedure — manual or automated
- Database migration handling during deployment

---

## 8. Code Quality Assessment

> **A senior dev review of every file. Without the snark.**

Naming, complexity, duplication, type safety. The stuff that makes a codebase pleasant or painful to work in six months from now.

**What we look for:**
- Naming clarity — no single-letter ambiguity, no misleading names
- Function and file size (50/300 lines rule of thumb)
- Code duplication and missing abstractions
- TypeScript strictness — `any` usage, `as` assertions, `@ts-ignore`
- Magic numbers, dead code, commented-out blocks
- `console.log` left in production paths
- Cyclomatic complexity in critical paths

---

## 9. API Documentation Audit

> **Checks if your API docs match the API.**

Inventories every endpoint, flags the ones missing schemas, and surfaces docs that lie about how the API actually behaves.

**What we look for:**
- Endpoint inventory with method, path, auth requirement
- Request and response schemas documented with examples
- Error response formats and status codes per endpoint
- Authentication flow documented end-to-end
- Pagination, rate limits, versioning policy
- Quick-start examples for common operations
- Stale docs contradicting actual behavior

---

## 10. Accessibility Audit

> **WCAG 2.1 AA, in plain English.**

Keyboard nav, screen readers, color contrast, semantic HTML. The stuff that decides whether half your users can actually use your product.

**What we look for:**
- Semantic HTML — heading hierarchy, landmarks, lists
- ARIA usage on custom widgets and dynamic content
- Keyboard navigation and focus management
- Color contrast ratios (4.5:1 normal, 3:1 large text)
- Form labels and error association
- Image alt text — informative vs decorative
- Focus indicators not removed by `outline: none`

---

## 11. Error Handling Review

> **Maps how your app fails — so failures stay graceful.**

From swallowed promises to 500 errors leaking stack traces. Reviews try-catch coverage, error boundaries, and the messages your users actually see.

**What we look for:**
- Async operations with no `.catch()` or try-catch
- Error swallowing — caught but not logged or rethrown
- Consistent API error response shape and status codes
- User-facing messages — actionable vs "something went wrong"
- React error boundaries on major UI sections
- Graceful degradation when external services fail
- Errors logged with context (userId, requestId, stack trace)

---

## 12. Data Management Audit

> **Database design, migrations, PII, and the audit trail nobody wrote.**

Schema design, data integrity, GDPR, retention. The kind of decisions that are expensive to undo once you have real data.

**What we look for:**
- Schema design — FK constraints, column types, nullability
- Migration safety — reversible, zero-downtime, in CI
- PII inventory and protection (logs, retention, GDPR erasure)
- Soft delete consistency across all queries
- Transaction usage on multi-step operations
- Audit trail for sensitive data changes
- Backup and recovery procedure documented

---

## 13. Scalability Assessment

> **Tells you what'll break at 10x traffic.**

Stateless design, caching layers, queue depth, query patterns at volume. Catches the architectural choices that work at 1k users and fail at 100k.

**What we look for:**
- Stateless app design — no in-memory session state
- Database connection pooling and read replicas
- Caching strategy and cache stampede prevention
- Background jobs via proper queue, not in-memory
- Rate limiting on public endpoints
- Cursor pagination on large datasets (offset is O(n))
- Circuit breakers for downstream services

---

## 14. Integrations Audit

> **Reviews every external API call. From Stripe to Slack.**

Third-party APIs are where reliability bugs hide. We check timeouts, retries, signature verification, and what happens when their service goes down.

**What we look for:**
- Timeout and retry configuration on external calls
- API keys stored in env vars, not hardcoded
- Webhook signature verification
- OAuth token refresh handling
- Response validation — don't trust external data blindly
- Circuit breakers and fallback strategies
- Latency and error rate monitoring per integration

---

## 15. Logging & Observability Audit

> **Are you actually able to debug prod, or just guess?**

Structured logs vs scattered `console.log`, correlation IDs, error aggregation. The infrastructure that decides whether incidents take 5 minutes or 5 hours.

**What we look for:**
- Centralized logger with structured (JSON) output
- Correlation IDs / request IDs for tracing
- Log levels used appropriately (error / warn / info / debug)
- PII and secrets masked from logs
- Authentication events logged (login, logout, failures)
- Background job lifecycle logged (start, success, fail, duration)
- Health checks and key metrics exposed

---

## 16. System Guide Audit

> **Could a new dev be productive on day 3? We tell you.**

README, setup steps, architecture overview, operational guides. The documentation gap between "your codebase" and "anyone else's codebase".

**What we look for:**
- README clarity — what does this system actually do?
- Setup instructions that work end-to-end on a fresh machine
- Environment variables documented with examples
- Architecture overview and tech stack rationale
- Development workflow (branching, review, CI)
- Domain glossary for non-obvious terms
- Operational guide — logs, debugging, migrations, jobs

---

## Source

All 16 prompts live in `prisma/seed.ts`. Update that file to change behavior; update this doc to change the summary. Keep them in sync: when a prompt changes materially, its section here probably needs to change too.

# Test Tiers

VibeAudit keeps tests in purpose-specific directories. Put new tests in the tier that matches their runtime and isolation model.

Directory contract: `tests/{unit,integration,db,components,e2e}`, plus `tests/checklist-engine/`. Shared test data is in `tests/fixtures/`.

## `unit/`

- Command: `npm run test` or `npm run test:unit`
- Runner: default Vitest config
- Isolation: pure functions and small modules only; no database, no network, no external services.
- Mocking: mock file system, queues, and service clients at the module boundary when needed.

## `integration/`

- Command: `npm run test` or `npm run test:integration`
- Runner: default Vitest config
- Isolation: currently Prisma-mocked integration tests; these remain in the fast default tier.
- Mocking: Prisma and external service clients may be mocked here. Do not add real database tests to this directory.

## `components/`

- Command: `npm run test` or `npm run test:components`
- Runner: default Vitest config with jsdom
- Isolation: React component tests with DOM assertions; no database and no network.
- Mocking: mock hooks, API calls, and browser APIs at the component boundary.

## `db/`

- Command: `npm run test:db`
- Runner: `vitest.db.config.ts`
- Isolation: real-DB tier using the `vibeaudit_test` PostgreSQL database. Tests use transactional rollback by default, and they do not mock Prisma.
- Setup: requires the dev Postgres service on port 5448. `npm run test:db` runs `scripts/setup-test-db.sh`, bootstraps `vibeaudit_test`, and runs migrations once before Vitest starts. The DB config reads `TEST_DATABASE_URL`, or derives it from `POSTGRES_PASSWORD` when unset.

## Migration Check

- Command: `npm run test:migrate-check`
- Runner: `scripts/migrate-check.sh`
- Isolation: creates a fresh disposable `vibeaudit_test_migrate_check_*` database, runs `prisma migrate deploy`, then checks the migrated database against `prisma/schema.prisma` with `prisma migrate diff --exit-code`.
- Setup: requires the dev Postgres service on port 5448 and `POSTGRES_PASSWORD` from `.env` or the shell. It does not require the reusable `vibeaudit_test` database to be bootstrapped first.

## `e2e/`

- Command: `npx playwright test` or `npm run test:e2e`
- Runner: Playwright
- Isolation: browser-level end-to-end tests against a running app. Authed specs use persisted storage state; anonymous specs use a cookie-less context.

## `checklist-engine/`

- Command: `npx vitest run -c vitest.checklist-engine.config.ts`
- Runner: `vitest.checklist-engine.config.ts`
- Isolation: tests that need the real pinned Opengrep binary. They are not part of `npm run test`.
- Run `bash scripts/checklist/install-opengrep.sh` first. The global setup checks the binary version and hash.
- The compiled run in `run-e2e.test.ts` also needs the migrated test database from the DB tier. Use `TEST_DATABASE_URL` or the same `POSTGRES_PASSWORD` as the DB tests. The test creates a temporary source and working copy.
- The pinned engine's `scan --validate` command fetches the public `p/semgrep-rule-lints` rules from `semgrep.dev`. Rule validation needs HTTPS access even when the input files are local.

## `fixtures/`

Shared test data, not a tier. `checklist/` holds the cases and repos for the checklist tests; `prisma-errors.ts` builds Prisma error classes.

## CI

`.github/workflows/ci.yml` runs on every push to `main` and on every pull request.

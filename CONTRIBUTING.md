# Contributing to VibeAudit

Thanks for helping. This page covers the setup, the tests and what a good pull request looks like.

Everyone in the project follows the [Code of Conduct](./CODE_OF_CONDUCT.md). Do not report a vulnerability in a public issue: see [SECURITY.md](./SECURITY.md).

## Before you start

- **A bug:** open an issue with the bug report form. Include the steps, what you expected and what happened.
- **A feature or a larger change:** open an issue with the feature request form first, so we can agree on the approach before you write the code.
- **A small fix** (a typo, a clear one-line bug): a pull request on its own is fine.

The issues and pull requests are at <https://github.com/cristianfilimon13/vibeaudit>.

## Development setup

You need Node.js 22 or newer, npm, Docker with Compose v2, and git.

```bash
git clone https://github.com/cristianfilimon13/vibeaudit.git && cd vibeaudit
cp .env.example .env          # set POSTGRES_PASSWORD, DATABASE_URL and AUTH_SECRET
docker volume create vibeaudit-oss_data
docker volume create vibeaudit-oss_redis
docker compose up -d          # Postgres on 5448, Redis on 6382
npm install                   # also runs prisma generate and installs the git hooks
npm run db:migrate
npm run db:seed
npm run dev                   # Next.js on http://localhost:3135 + the worker
```

The two `docker volume create` commands run once. The volumes are external, so the data survives a rebuild or a renamed folder.

To audit a local repo in dev, set `FS_PROJECT_ROOT` in `.env` to an absolute folder that holds the repo, then restart `npm run dev`. `ALLOW_FILESYSTEM_PROJECTS` is `true` by default. The CLI engines need the `claude` or `codex` CLI on your PATH, logged in.

Read these before a larger change:

- [ARCHITECTURE.md](./ARCHITECTURE.md): the system map and the layer boundaries.
- [CLAUDE.md](./CLAUDE.md): the project rules, for people and coding agents.
- [docs/00_reference/](./docs/00_reference/): the API, the business rules, the engines, the run lifecycle and the brand voice.

## Tests

The test tiers are described in [tests/README.md](./tests/README.md).

| Command | What it runs |
|---------|--------------|
| `npm run lint` | ESLint |
| `npm run check` | TypeScript (`tsc --noEmit`) |
| `npm run test:unit` | Unit tests |
| `npm run test:components` | React component tests |
| `npm run test:integration` | Integration tests (Prisma is mocked) |
| `npm run test:db` | The real-database tests, on `vibeaudit_test` |
| `npm run test:migrate-check` | Checks that the migrations match `prisma/schema.prisma` |
| `npm run test:e2e` | Playwright end-to-end tests |

`test:db` and `test:migrate-check` need the dev Postgres on `127.0.0.1:5448`. They read `POSTGRES_PASSWORD` from `.env`. `test:db` creates `vibeaudit_test` if it is missing and applies the migrations to it. To use another test database, set `TEST_DATABASE_URL` to it, and set `POSTGRES_HOST`, `POSTGRES_PORT` and `TEST_DB_NAME` to the same server and name. The scripts create the database from those three; the migrations and the tests use the URL.

Run Playwright when your change touches a full user flow.

### Git hooks

`npm install` installs the hooks with Husky.

| Hook | Runs |
|------|------|
| `pre-commit` | `npm run lint`, then the unit tests |
| `pre-push` | The unit, component and integration tests, then `npm run test:db`, then `npm run test:migrate-check` |

The pre-push hook needs Postgres and Redis up (`docker compose up -d`). If they are down, it fails with connection errors.

## Code rules

The full list is in [CLAUDE.md](./CLAUDE.md). The ones a review checks first:

- An API route does: auth, then Zod validation, then a Prisma query scoped to the user, then the `success()` or `serverError()` helper.
- Business entities are soft-deleted. Reads filter `deletedAt: null`. Nothing is hard-deleted.
- Every `findMany` has a `take` limit.
- New relations set `onDelete` explicitly.
- Logs go through `@/lib/logger`. No `console.log`.
- Fix the cause of an error. No `@ts-ignore`, `@ts-expect-error`, `eslint-disable`, or a `catch` that hides the error.
- UI copy follows [docs/00_reference/BRAND-VOICE.md](./docs/00_reference/BRAND-VOICE.md).

A bug fix comes with a test that fails before the fix and passes after it.

## Branches and commits

Name a branch with a type prefix and a short kebab-case description:

| Prefix | Use for |
|--------|---------|
| `feature/` | A new capability |
| `fix/` | A bug fix or a regression |
| `chore/` | Tooling, docs, dependencies, maintenance |

Use conventional commit subjects:

```text
feat(area): short imperative summary
fix(area): short imperative summary
docs(area): short imperative summary
test(area): short imperative summary
chore(area): short imperative summary
```

The body says what changed and why. Keep one topic per commit.

## Pull requests

The pull request template has the checklist. In short:

- The change does one thing. No unrelated refactors.
- The tests cover the changed behavior, at the lowest tier that can.
- `npm run lint`, `npm run check` and the test tiers you touched pass.
- A UI change works with the keyboard, shows the focus, and labels its controls.
- The docs change when the behavior, the setup, the API or a business rule changes.

## License of your contribution

VibeAudit is licensed under the GNU Affero General Public License v3.0 only. By opening a pull request, you agree that your contribution is licensed under the same license ([LICENSE](./LICENSE)).

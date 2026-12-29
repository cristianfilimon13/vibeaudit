# VibeAudit

A second pair of eyes that knows your codebase. Self-hosted, on your own machine.

VibeAudit reads a repo, learns its stack, and audits it in 16 domains. Each domain gets a grade (A++ down to E) and a list of findings: where the problem is, why it matters, and what to change. Run it again next week and you see what got better and what got worse.

> **Early release (1.0.1).** See [what changed](./CHANGELOG.md) and read the [known limits](#known-limits) before you act on a grade. Report a problem in the [issues](https://github.com/cristianfilimon13/vibeaudit/issues). Report a vulnerability privately, as [SECURITY.md](./SECURITY.md) explains.

![The project page: a grade per domain, with the count of findings by severity](./docs/assets/project-page.png)

## What it does

- **16 domains.** Security, architecture, performance, testing, business rules, dependencies, DevOps, code quality, API docs, accessibility, error handling, data management, scalability, integrations, logging and observability, and the system guide. Details: [docs/00_reference/AUDITS-OVERVIEW.md](./docs/00_reference/AUDITS-OVERVIEW.md).
- **Findings over time.** A comparative run carries the open findings of the last run forward and marks the ones that went away. You mark a finding `RESOLVED` or `ACCEPTED_RISK`. When a re-check or a comparative run confirms the fix, the finding is `FIXED`, and `FIXED` stays locked.
- **Runs on your CLI subscription.** The default engine is the Claude CLI, logged in to your own Claude account. The Codex CLI works the same way with a ChatGPT account. You need no API key. The Claude API and OpenRouter engines are there too, with a spending cap per project.
- **Test a model before an audit.** Super-admins can choose the default engine and test Claude CLI and Codex CLI models in **Settings → Integrations → Audit engine**. Changes apply to the next audit without a restart.
- **Self-hosted.** The app, the database and the clones stay on your machine. The source is a local folder (mounted read-only), a GitHub repo through a personal access token, or a GitHub repo through your own GitHub App. The engine sends the code it reads to its provider (Anthropic, OpenAI or OpenRouter). VibeAudit redacts detected secrets in the findings before it stores them.

## A closer look

![An audit run: the grade and the findings of each domain](./docs/assets/run-page.png)

![One finding: where the problem is, why it matters and what to change](./docs/assets/finding.png)

## Known limits

- **Results vary between runs.** A language model does the audit, so two runs on the same code can give different grades and findings. Read the trend over a few runs, not one grade.
- **Secret detection is a heuristic.** Before it stores a finding, VibeAudit redacts the secrets it knows: keys with a known prefix (for example `sk-`, `ghp_`, AWS `AKIA`/`ASIA` and Stripe `sk_live_`/`rk_live_`), `*SECRET*=`, `*TOKEN*=` and `*PASSWORD*=` assignments, with the value bare or between quotes, and `proto://user:pass@host` strings. It misses the rest, for example hardcoded passwords and secrets under a lowercase name.
- **Your code goes to the engine's provider.** The engine sends the code it reads to Anthropic (Claude CLI or API), OpenAI (Codex CLI) or OpenRouter. Pick the engine whose terms fit the code you audit.
- **Checklist mode is experimental.** Every audit started in the app uses the standard audit. The [command-line script](./scripts/README.md) can compile a checklist and approve it with `--approve`. That approval does not guarantee that Opengrep applied the external rule checks. The app has no screen for approving a checklist or selecting it for a domain.

## Quick start

You need Docker with Compose v2.20.3 or newer, git and openssl.

```bash
git clone https://github.com/cristianfilimon13/vibeaudit.git && cd vibeaudit
./scripts/init-env.sh
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml exec worker claude auth login   # Codex: codex login --device-auth
open http://localhost:3135   # Linux: xdg-open
```

What each step does:

1. Gets the code.
2. Writes `.env.production` with fresh secrets (mode 600) and creates the two Docker volumes for Postgres and Redis. The repos you want to audit go in `~/code`; pass another folder as the first argument to change that.
3. Builds the images and starts Postgres, Redis, the migrations, the web app and the worker. The first build takes several minutes.
4. Logs the Claude CLI in, inside the container. No browser opens there: open the link it prints, sign in, and paste the code back. The login is kept on a volume, so a rebuild does not log you out.
5. Opens the app. Create the first account. It becomes the admin, and registration then closes.

To run your first audit, create a project with the **Filesystem** source and an absolute path inside `~/code`, for example `/Users/you/code/my-app` or `/home/you/code/my-app`. For a git repo, VibeAudit audits the committed state of the project's branch; uncommitted changes are not part of the audit. A folder without `.git` is audited whole, as it is on disk.

Running this from a folder that already has a dev `.env`? Read [SELF-HOSTING.md](./SELF-HOSTING.md#run-the-stack-from-a-dev-checkout) first: the two stacks share names by default.

## Self-hosting

[SELF-HOSTING.md](./SELF-HOSTING.md) covers the rest: the required and optional settings, filesystem repos, your own GitHub App or a token, the CLI logins, backups, a forgotten password, a full reset and the install check.

## Development

The dev setup runs Next.js and the worker on your machine, with Postgres and Redis in Docker.

Install [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) first. The Legacy Messages Tool Loop (`claude_sdk`) and OpenRouter engines use it for their Grep and Glob tools. Without it, those two tools return an error. The Docker images include it.

| Service | Port |
|---------|------|
| Next.js | 3135 |
| PostgreSQL | 5448 |
| Redis | 6382 |

```bash
cp .env.example .env          # set POSTGRES_PASSWORD, DATABASE_URL and AUTH_SECRET
docker volume create vibeaudit-oss_data
docker volume create vibeaudit-oss_redis
docker compose up -d          # Postgres + Redis
npm install                   # also runs prisma generate
npm run db:migrate
npm run db:seed               # the 16 audit prompts
npm run dev                   # Next.js on http://localhost:3135 + the worker
```

| Symptom | Fix |
|---------|-----|
| Prisma client is missing or stale | Run `npx prisma generate`. `npm install` also runs it; `npm run db:migrate` does not. |
| Redis or Postgres connection refused | Run `docker compose up -d`. Dev expects Postgres on `localhost:5448` and Redis on `localhost:6382`. |
| `external volume not found` | Create the two volumes with `docker volume create` (see above). |
| NextAuth reports `AUTH_SECRET missing` | Set `AUTH_SECRET` in `.env`. |

Tests, branches, commits and pull requests: [CONTRIBUTING.md](./CONTRIBUTING.md). The system map: [ARCHITECTURE.md](./ARCHITECTURE.md). Rules for contributors and coding agents: [CLAUDE.md](./CLAUDE.md). Long-term reference (API, business rules, engines): [docs/00_reference/](./docs/00_reference/).

## Security

Report a vulnerability privately; see [SECURITY.md](./SECURITY.md). Everyone in the project follows the [Code of Conduct](./CODE_OF_CONDUCT.md).

## License

VibeAudit is licensed under the GNU Affero General Public License v3.0 only (`AGPL-3.0-only`). See [LICENSE](./LICENSE).

The Docker build downloads third-party tools, including Claude Code and Codex. Review their [licenses and service terms](./THIRD-PARTY.md) before building or distributing an image.

If you run a modified version for other users over a network, section 13 asks you to offer them its source. Every signed-in page has a **Source** link in the footer. It points at this repo; set `SOURCE_CODE_URL` to the source of your version.

# Self-hosting VibeAudit

This guide covers the Docker stack in `docker-compose.prod.yml`. The short version is the [quick start in the README](./README.md#quick-start). Every command below runs from the repo root.

## Contents

- [What you need](#what-you-need)
- [What the stack runs](#what-the-stack-runs)
- [What the build downloads](#what-the-build-downloads)
- [Settings](#settings)
- [Accounts and sign-up](#accounts-and-sign-up)
- [Filesystem repos](#filesystem-repos)
- [Audit engines and the CLI login](#audit-engines-and-the-cli-login)
- [Graph indexing](#graph-indexing)
- [GitHub repos](#github-repos)
- [Expose the app on a network](#expose-the-app-on-a-network)
- [The Source link](#the-source-link)
- [Update](#update)
- [Upgrade notes](#upgrade-notes)
- [Back up and restore](#back-up-and-restore)
- [Forgotten password](#forgotten-password)
- [Full reset](#full-reset)
- [Check the install](#check-the-install)
- [Run the stack from a dev checkout](#run-the-stack-from-a-dev-checkout)
- [Troubleshooting](#troubleshooting)

## What you need

- Docker with Compose v2.20.3 or newer. The stack uses the Compose `include` element.
- git and openssl on the host. `scripts/init-env.sh` uses openssl for the secrets.
- To run the app without Docker: git 2.31 or newer. Git reads the GitHub token from `GIT_CONFIG_COUNT`, and older versions ignore it.
- A Claude subscription for the Claude CLI, or a ChatGPT plan for the Codex CLI. An Anthropic or OpenRouter API key works too (see [Audit engines](#audit-engines-and-the-cli-login)).

## What the stack runs

| Service | What it does |
|---------|--------------|
| `db` | Postgres 17. Data on the external volume `vibeaudit-selfhost_data`. |
| `redis` | Redis 7 with a password, for the job queue. Data on the external volume `vibeaudit-selfhost_redis`. |
| `migrate` | Runs once on every start: applies the migrations, then seeds the audit prompts and the check catalog. It adds only what is missing: a prompt that already exists keeps its text ([Update](#update) shows how to refresh it). |
| `web` | The Next.js app, published on `127.0.0.1:3135`. |
| `worker` | Runs the audits: clones, prompt generation, the 16 domains, the follow-up checks. |

`db` and `redis` are only on an internal Docker network, with no published port. `web` and `worker` also have a network with internet access, for the LLM providers and GitHub.

Both app images include git, ripgrep, the Claude CLI and the Codex CLI. The app runs as the user `vibeaudit` (uid 1001).

Volumes:

| Volume | Holds | Removed by `down -v` |
|--------|-------|----------------------|
| `vibeaudit-selfhost_data` | Postgres | No (external) |
| `vibeaudit-selfhost_redis` | Redis: queues and caches | No (external) |
| `vibeaudit-selfhost_cli-claude` | The Claude CLI login | Yes |
| `vibeaudit-selfhost_cli-codex` | The Codex CLI login | Yes |
| `vibeaudit-selfhost_clones` | GitHub clones and the working copies of filesystem projects | Yes |

The `vibeaudit-selfhost_` prefix of the last three is the Compose project name. `docker-compose.prod.yml` sets it with `name: vibeaudit-selfhost`, so it does not change with the folder name. `-p <name>` or `COMPOSE_PROJECT_NAME` overrides it.

## What the build downloads

The image build and CI download from these sources. The last column says what checks the content of each download.

| Source | What | What checks the content |
|--------|------|-------------------------|
| npm registry | The app's dependencies | The integrity hashes in `package-lock.json`. CI also runs `npm audit signatures`. |
| npm registry | The Claude CLI and the Codex CLI | The integrity hashes in `docker/agent-clis/package-lock.json`, the lockfile of their own manifest `docker/agent-clis/package.json`. |
| Docker Hub | The base images: Node, Postgres, Redis, and gitleaks in CI | The `@sha256` digest in the `Dockerfile`, the compose files and the CI workflow. |
| GitHub Releases | Opengrep, in the worker image | The sha256 pinned in `scripts/checklist/install-opengrep.sh`. |
| Alpine package repositories | The `apk` packages, such as git, ripgrep and openssl | No version pin. They come from the Alpine release of the base image, and the base image is pinned by digest. |
| `binaries.prisma.sh` | The Prisma engines | A checksum from the same host. |
| Google Fonts | The Geist fonts, at `next build` | Nothing. They are only assets. |
| GitHub Releases | The native binding of `better-sqlite3`, in CI only, with `npm rebuild better-sqlite3` | Nothing. It is the default of the package. The image does not have it (see [Graph indexing](#graph-indexing)). |
| GitHub | The actions `actions/checkout` and `actions/setup-node`, in CI only | The commit SHA pinned in each `uses:` line of `.github/workflows/ci.yml`. |
| Node.js release downloads, through `actions/setup-node` | The Node 24 toolchain, in CI only | No hash pin in the workflow. The action that downloads it is pinned by commit SHA. |
| Ubuntu package repositories | `postgresql-client`, in CI only, when the runner has no `psql` | No version pin. `apt` checks the signature of the Ubuntu repositories. |

The image runs no install script of the app's lockfile. CI runs one: `npm rebuild better-sqlite3` runs the install script of `better-sqlite3`. CI runs its other setup steps by name, such as `npx prisma generate`. The image runs one install script of the CLI lockfile: the install step of Claude Code.

## Settings

`./scripts/init-env.sh` writes `.env.production` from [`.env.example`](./.env.example), with fresh secrets, and file mode 600. It also creates the two external volumes. Run it again at any time: it leaves an existing `.env.production` as it is and only creates missing volumes.

```bash
./scripts/init-env.sh                        # repos in ~/code
./scripts/init-env.sh /srv/repos             # repos in another folder
VIBEAUDIT_PORT=3200 ./scripts/init-env.sh    # another port (AUTH_URL follows it)
./scripts/init-env.sh --force                # new file; the old one is kept as .env.production.bak-<time>
```

`--force` makes new passwords. It keeps the repos folder, the port, the bind address, the app URL and the volume names of the old file, unless you set them again. An existing Postgres volume keeps the password it was created with, so the new `DATABASE_URL` cannot log in. Restore the backup file, or remove the volume to start empty ([Full reset](#full-reset)).

Without `--force`, the existing file decides the volume names. A `VIBEAUDIT_DB_VOLUME` or `VIBEAUDIT_REDIS_VOLUME` in your shell that differs from the file is an error, and the script changes nothing. To use another volume, run `VIBEAUDIT_DB_VOLUME=<name> ./scripts/init-env.sh --force`.

To change a setting later, edit `.env.production`, then apply it:

```bash
docker compose -f docker-compose.prod.yml up -d
```

[`.env.example`](./.env.example) lists every setting with its default, marked `REQUIRED` or `OPTIONAL`. `.env.production` has the same lines. A commented key (`# KEY=…`) uses its default. The value shown is that default or an example: the comment above it names the default. To change the key, remove the `# ` and set the value.

### Required

`init-env.sh` fills in all of them.

| Key | What it is |
|-----|------------|
| `DATABASE_URL` | The Postgres connection: `postgresql://vibeaudit:<POSTGRES_PASSWORD>@db:5432/vibeaudit?schema=public`. |
| `POSTGRES_PASSWORD` | The Postgres password. Used only when the database volume is empty. |
| `AUTH_SECRET` | Signs the session cookies and derives the keys for stored OAuth tokens and for the Resend API key saved in Settings. At least 32 characters. In production the app refuses to start with a placeholder from `.env.example`: the current one or one from an older release. |
| `AUTH_URL` | The URL users open: exactly the address in the browser bar (scheme, host and port). A request from any other address is refused with `403 ORIGIN_MISMATCH`, see [Expose the app on a network](#expose-the-app-on-a-network). `init-env.sh` writes `http://localhost:<VIBEAUDIT_PORT>`. |
| `REDIS_URL` | `redis://:<REDIS_PASSWORD>@redis:6379`. |
| `REDIS_PASSWORD` | The Redis password. |
| `QUEUE_SIGNING_SECRET` | Signs the queue jobs. At least 32 characters. |
| `FS_PROJECT_ROOT` | The host folder with the repos to audit. See [Filesystem repos](#filesystem-repos). |

### Optional, the ones you are most likely to set

| Key | Default | What it does |
|-----|---------|--------------|
| `ALLOW_SIGNUP` | `false` | `true` keeps registration open after the first account. |
| `SOURCE_CODE_URL` | this repo | The target of the **Source** link. Set it when you run a modified version. |
| `VIBEAUDIT_BIND` | `127.0.0.1` | The address the web port binds to. |
| `VIBEAUDIT_PORT` | `3135` | The published web port. |
| `NEXT_PUBLIC_APP_URL` | `http://localhost:3135` | The app URL in emails. Keep it equal to `AUTH_URL`. |
| `GITHUB_TOKEN_ENCRYPTION_KEY` | set by `init-env.sh` | Encrypts a saved GitHub personal access token. |
| `ANTHROPIC_KEY_ENCRYPTION_KEY` | set by `init-env.sh` | Encrypts an Anthropic API key a user saves in Settings. |
| `GITHUB_APP_*` (six keys) | blank | Your GitHub App. See [GitHub repos](#github-repos). |
| `ANTHROPIC_API_KEY` | blank | The Anthropic key for the Claude API and Claude SDK engines. |
| `OPENROUTER_API_KEY` | blank | The key for the OpenRouter engine. |
| `DEFAULT_PROJECT_CAP_USD` | blank | The 30-day spend cap of a new project on the API engines with the instance key. Blank means no cap. `10` covers about 2 full audits. The first 30-day cycle starts when the project is created. |
| `AUDIT_REFINEMENT_REVIEWER_MAX_CALLS` | `50` | The most reviewer calls one refinement makes (10 findings per call). At the cap the reviewer stops, the rest of the findings keep their raw severity, and the refinement is `PARTIAL_FAILED` with `reviewer_call_cap_reached`. It applies on every engine: the CLI and a user's own key too, which the USD budgets do not bound. |
| `AUDIT_RECONCILE_RESCAN_MAX_CALLS` | `50` | The most rescan calls in one comparative run (10 findings per call). At the cap the rest of the earlier findings get no verdict and carry over as still present. The manual re-check refuses, with `400 recheck_call_cap`, a selection that needs more calls. Every engine. |
| `AUDIT_RECONCILE_MATCH_MAX_CALLS` | `100` | The most semantic match calls in one comparative run. At the cap the rest of the new findings stay unmatched and count as new. Every engine. |
| `RESEND_API_KEY` | blank | Sends the run emails through Resend. Without a key, no email goes out. Set `EMAIL_FROM` too. |
| `EMAIL_FROM` | `VibeAudit <notifications@example.com>` | The sender of the run emails. Required when `RESEND_API_KEY` is set: use an address on a domain you verified in Resend. Resend cannot verify `example.com`, so it rejects every send from the default. |
| `TRUSTED_PROXY_COUNT` | `1` | The number of reverse proxies in front of the app. With no proxy, the per-IP rate limits do not hold: see [Expose the app on a network](#expose-the-app-on-a-network). Each proxy must append the client address to `X-Forwarded-For`; the app does not read `X-Real-IP`. |
| `LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug`. |
| `SENTRY_DSN` | blank | Sends server and worker errors to Sentry. Events pass through the same secret scrubber as the logs. |
| `NEXT_PUBLIC_SENTRY_DSN` | blank | Set at build time to enable the browser SDK. The standard Docker build does not read it, and the app's CSP (`connect-src 'self'`) blocks browser delivery to Sentry. |

### Set by the compose file

The compose file sets these for `web` and `worker`, and its values win over `.env.production`:

| Key | Value |
|-----|-------|
| `NODE_ENV` | `production` |
| `CLAUDE_CONFIG_DIR` | `/var/lib/vibeaudit/claude` (the `cli-claude` volume) |
| `CODEX_HOME` | `/var/lib/vibeaudit/codex` (the `cli-codex` volume) |
| `CLONE_BASE_DIR` | `/var/lib/vibeaudit/clones` (the `clones` volume) |

`FS_PROJECT_ROOT` and `ALLOW_FILESYSTEM_PROJECTS` come from `.env.production`. `ALLOW_FILESYSTEM_PROJECTS` defaults to `true` in this stack.

### Read from the environment, not in `.env.example`

Add them to `.env.production` if you need them.

| Key | What it does |
|-----|--------------|
| `DATABASE_POOL_MAX` | Postgres connections per process. Default: 10 in production. |
| `REDIS_CA_FILE` | A CA file, to verify a `rediss://` Redis that you run yourself. |
| `REDIS_TLS_SERVERNAME` | The name to check in that Redis certificate. Default: the host in `REDIS_URL`. |

## Accounts and sign-up

On an empty instance, the sign-in page shows a form for the first account. That account becomes the admin. The form signs you in when it creates the account, so you go straight to the dashboard. After the first account, registration closes: the app refuses a new account, by email and password or by GitHub sign-in.

To let more people register, set `ALLOW_SIGNUP=true` and run `up -d`. The new accounts get the `USER` role. Set it back to `false` to close registration again. Existing accounts keep working.

With `ALLOW_SIGNUP=true`, every account runs the API engines on the instance keys (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`). The Anthropic engines use the user's own key only on a project with BYOK turned on, after the user saves the key in Settings. The instance sets no spend limit: each project has a 30-day cap, but the project's owner sets or clears it, it is blank (no limit) by default, and there is no cap per account. See [Audit engines and the CLI login](#audit-engines-and-the-cli-login).

With `ALLOW_SIGNUP=true`, all accounts share the same queues and one worker. Each queue runs its jobs in the order they arrive (first in, first out). Nothing makes the queues fair between accounts: the runs of one account can make the runs of another account wait. There is no operator tool for the jobs of one user. To clear them, the owner deletes the project: the delete cancels the project's runs, and their queued jobs stop when the worker reaches them.

There is no email password reset. See [Forgotten password](#forgotten-password).

## Filesystem repos

A filesystem project audits a git repo in a folder on the host.

- The repo must be inside `FS_PROJECT_ROOT` (default: `~/code`). `web` and `worker` mount that folder **read-only**, at the same absolute path. A path you type in the app is the same path on the host.
- In the app, create a project with the **Filesystem** source and the absolute path of the repo, for example `/home/you/code/my-app`. The path must be inside `FS_PROJECT_ROOT`, after symlinks, and not `FS_PROJECT_ROOT` itself.
- VibeAudit never writes to the source. On every run, it clones the project's branch into a working copy on the `clones` volume, and the audit reads that copy.
- **For a git repo, only the committed state of the project's branch is audited.** Uncommitted changes, and the branch that is checked out on the host, do not matter. Commit first, then run the audit.
- A folder without `.git` is copied whole, without `node_modules/` and `.git/`. Every file in it is audited, uncommitted or not, a local `.env` too.
- The copy of a git repo is consistent: it is one commit. A folder without `.git` is copied file by file, as it is at that moment. If you change files during the copy, the audit can see a mix of old and new files.
- The working copy has no symlinks. A link becomes a text file that holds the link's target, so the audit does not read the file the link points to. A link inside the repo changes too: the audit can report it as a broken file.

Permissions. The app runs as uid 1001, so it reads the folder as "others". Folders need `o+rx` and files need `o+r`. A checkout made with the usual umask (022) already has them. A folder made by `mktemp -d` does not (it is 0700).

macOS. Docker Desktop and Colima share your home folder with their VM by default, but not `$TMPDIR`. Keep `FS_PROJECT_ROOT` under `$HOME`.

To change the folder, set `FS_PROJECT_ROOT` in `.env.production` and run `up -d`. Projects with a path outside the new folder then fail.

## Audit engines and the CLI login

The default engine is the **Claude CLI** (`claude_cli`). It runs on your Claude subscription and needs no API key. Log in once, inside the worker:

```bash
docker compose -f docker-compose.prod.yml exec worker claude auth login
docker compose -f docker-compose.prod.yml exec worker claude auth status
```

The container has no browser. The CLI prints a link: open it on any machine, sign in, and paste the code back into the terminal.

For the **Codex CLI** (`codex_cli`, on a ChatGPT plan):

```bash
docker compose -f docker-compose.prod.yml exec worker codex login --device-auth
docker compose -f docker-compose.prod.yml exec worker codex login status
```

`--device-auth` prints a link and a code to enter on any machine. Plain `codex login` waits for a browser on the container's localhost, which you cannot reach.

The login lives on a volume (`cli-claude`, `cli-codex`) that `web` and `worker` share. You log in once, in `worker`; `web` uses the same login for prompt regeneration, phase detection and re-checks. The login survives `up -d --build`, `up -d --force-recreate` and `down`. Only `down -v`, or removing the volume, logs you out.

The `web` process runs the CLI for those three actions. It can also run the CLI to match findings between two results for the same domain and to review findings when a super admin reruns refinement.

Both `web` and `worker` pass only allowlisted environment variables to the CLI. Each call runs in its own process group. A timeout, a cancellation or more than 32 MiB on stdout (`CLI_STDOUT_MAX_BYTES`) stops the whole group. Both processes clean up live CLI groups on shutdown signals (`SIGINT`, `SIGTERM` and `SIGHUP`).

Treat every audited repo as untrusted input. With `ALLOW_SIGNUP=true`, any user can submit code that the instance's CLI reads under your login. Keep registration closed unless you trust the people who can reach your instance.

The first account (the super admin) can set the instance default in **Settings → Integrations → Audit engine**. To try a Claude CLI or Codex CLI model, enter its name, select **Save changes**, then **Test**. The web app sends one short prompt from an empty folder using the shared CLI login. This can count against your subscription allowance.

Clearing a model and saving restores the value from `CLAUDE_CLI_MODEL` or `CODEX_CLI_MODEL`. If the variable is unset, Claude CLI uses `sonnet` and Codex CLI chooses its own model. Changes in Settings apply to the next audit without restarting the stack. Runs with a saved model selection keep it when resumed.

The super admin can also choose an engine for a single run from the **Engine** menu on the project page.

| Engine | Needs |
|--------|-------|
| `claude_api`, `claude_sdk` | `ANTHROPIC_API_KEY`, or a user's own Anthropic key saved in Settings |
| `openrouter` | `OPENROUTER_API_KEY` |

The API engines spend money. You pay for the instance key (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`), so a new project has no 30-day cap by default. To stop runs at an amount, set `DEFAULT_PROJECT_CAP_USD` for every new project, or set a cap on one project in its settings. A project with a cap stops at it. A project without a cap has no limit. A super-admin can raise a cap for a time with an override; on a project without a cap, the override does nothing. A change to `DEFAULT_PROJECT_CAP_USD` does not touch the projects that already exist: change their cap in each project's settings. The owner of a project can change its cap, so the cap is the owner's budget, not a limit of the instance. The cap counts the spend of one project. There is no total per user or per instance, so a new project starts at zero. The first 30-day cycle starts when the project is created, not on the 1st of the month. Each next cycle starts when the last one ends. A user's own Anthropic key is billed to that user and has no cap. The CLI engines run on your subscription and have no cap.

The engines are compared in [docs/00_reference/ENGINES.md](./docs/00_reference/ENGINES.md).

## Graph indexing

Graph indexing gives the audits context from a graph of the repo's code. It works only on a dev checkout. The Docker image has no `code-review-graph` CLI and no native binding of `better-sqlite3`, so audits in the stack run without graph context.

The web server and worker use Node's built-in SQLite to lock working copies even with graph indexing off. Mount the same clone volume in both services. It must support file locking. Leave the files under `.locks/` in place.

In the Docker stack, keep `AUDIT_GRAPH_INDEXING_ENABLED` off. Off is the default. With the flag on, a run fails at the index phase with an error about the missing native binding of `better-sqlite3`. The error is not about the missing CLI: the run opens the graph store before it starts the `code-review-graph` CLI.

On a dev checkout, `npm install` builds the `better-sqlite3` binding. Install `code-review-graph` yourself and put it on `PATH`. The project is tested with `code-review-graph` 2.3.9. The project pins no version and no hash of the tool, so you are responsible for where it comes from.

The indexer gets a limited environment. The allowlist includes `PATH` (with `~/.local/bin` first), `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE` and `TZ`. VibeAudit sets `CRG_DATA_DIR` and `CRG_REPO_ROOT` for the project. It leaves out `DATABASE_URL`, `AUTH_SECRET` and the instance keys. If the indexer needs extra variables, list their names in `AUDIT_CLI_ENV_PASSTHROUGH`, separated by commas. The audit CLIs get those variables too.

## GitHub repos

You can audit GitHub repos in two ways: a personal access token, or your own GitHub App. Both clone into the `clones` volume.

### Personal access token

1. Create a token on GitHub. A classic token needs the `repo` scope. A fine-grained token needs read access to **Contents** and **Metadata** on the repos you audit. VibeAudit cannot check the permissions of a fine-grained token when you save it, so it accepts the token and only logs a warning on the server.
2. In the app, open **Settings → Integrations** and save the token in the **GitHub integration** card.

The token is encrypted with `GITHUB_TOKEN_ENCRYPTION_KEY`, which `init-env.sh` sets.

### Your own GitHub App

The App gives GitHub sign-in and access to the repos you install it on, with read-only permissions. Set all six `GITHUB_APP_*` keys, or none: a partial set stops the app at start.

#### From the app (recommended)

GitHub creates the App from a manifest with the values of the manual steps below, built from `AUTH_URL`. Set `AUTH_URL` to its final value first: the App's URLs come from it.

1. Sign in as the admin (the first account). Open **Settings → Integrations**. The **Create the GitHub App** card shows while the instance has no App.
2. To audit an organization's repos, enter the organization's name. Leave it blank for your personal account. The App can be installed only on the account that owns it.
3. Click **Create on GitHub**, then confirm on GitHub. Finish within one hour, in the same browser.
4. GitHub sends you back to a page with the six `GITHUB_APP_*` lines. Copy them into `.env.production` now: the page shows them once, and the app does not store them.
5. Run `docker compose -f docker-compose.prod.yml up -d`. Then click **Install GitHub App** in **Settings → Integrations**.

If you lose the lines before you save them, delete the App on GitHub (**Settings → Developer settings → GitHub Apps**) and start again. You can also keep the App: on its settings page, generate a new client secret and private key and set a new webhook secret, then write the six keys by hand.

#### By hand

1. On GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App** (on your account, or on an organization).
2. Fill in, with `<AUTH_URL>` as the value of `AUTH_URL`:

   | Field | Value |
   |-------|-------|
   | Homepage URL | `<AUTH_URL>` |
   | Callback URL | `<AUTH_URL>/api/auth/callback/github` |
   | Request user authorization (OAuth) during installation | Off |
   | Setup URL | `<AUTH_URL>/api/integrations/github/callback` |
   | Redirect on update | On |
   | Webhook: Active | On |
   | Webhook URL | `<AUTH_URL>/api/webhooks/github` |
   | Webhook secret | The output of `openssl rand -hex 32` |

3. Permissions, all read-only:

   | Permission | Access |
   |------------|--------|
   | Repository → Contents | Read-only |
   | Repository → Metadata | Read-only (GitHub requires it) |
   | Account → Email addresses | Read-only |

4. Subscribe to no extra events. GitHub always sends `installation` and `installation_repositories`, the two events VibeAudit handles. When you remove the App or a repo from it, the webhook marks the affected projects as disconnected.
5. Create the App. Then, on its settings page, generate a client secret and a private key.
6. Add the six values to `.env.production`:

   | Key | Value |
   |-----|-------|
   | `GITHUB_APP_ID` | The App ID |
   | `GITHUB_APP_CLIENT_ID` | The Client ID |
   | `GITHUB_APP_CLIENT_SECRET` | The client secret |
   | `GITHUB_APP_PRIVATE_KEY_BASE64` | The private key, base64 on one line: `base64 < private-key.pem \| tr -d '\n'` |
   | `GITHUB_APP_WEBHOOK_SECRET` | The webhook secret from step 2 |
   | `GITHUB_APP_SLUG` | The last part of the App's public URL, `https://github.com/apps/<slug>` |

7. Run `docker compose -f docker-compose.prod.yml up -d`. **Continue with GitHub** on the sign-in page now works, and the **GitHub integration** card in **Settings → Integrations** can install the App.

GitHub must reach the webhook URL. On an instance it cannot reach (for example `localhost`), sign-in and repo access still work, but a removed installation is not reported to VibeAudit: the audit of that project then fails at the clone.

## Expose the app on a network

The web port binds to `127.0.0.1` by default, so only the host can open it. Create the first account before you expose the host: on an empty instance, anyone who opens the sign-in page can create it, and it becomes the admin (see [Accounts and sign-up](#accounts-and-sign-up)). To serve other machines:

1. Put a TLS reverse proxy (Caddy, nginx, Traefik) in front of the app. Do not publish plain HTTP to the internet.
2. In `.env.production`, set `AUTH_URL` and `NEXT_PUBLIC_APP_URL` to the public URL, for example `https://audit.example.com`. An `https` URL turns on secure cookies.
3. Set `VIBEAUDIT_BIND` to the address the proxy reaches, for example `0.0.0.0`, or keep `127.0.0.1` when the proxy runs on the same host.
4. Set `TRUSTED_PROXY_COUNT` to the number of proxies in front of the app (default `1`). The per-IP rate limits read the client IP from `X-Forwarded-For` with it. With no proxy in front, a client writes that header itself and gets around the per-IP limits. When Redis is down, the limits let every request through and write a `rate_limit_redis_unavailable` warning to the log.

   Do not let the proxy cache `/api/*`. The API responses hold per-user data, and the app sends `Cache-Control: private, no-store` on each of them.
5. Run `docker compose -f docker-compose.prod.yml up -d`.

If you use a GitHub App, change its URLs to the new `AUTH_URL` too.

VibeAudit refuses a change (a save, a delete, a new project, a registration) sent from any address other than `AUTH_URL`. This stops another site from acting with your session. The address must match in scheme, host and port: `http://127.0.0.1:3135` is not `http://localhost:3135`, and `http://` is not `https://`. Capitals in the host and a default port (`:443`) do not count. Pages still load from another address, but every save fails with `403 ORIGIN_MISMATCH`, and the registration form says the address is wrong. Each refusal writes one server log line:

```
{"level":"warn","message":"origin_check_failed","method":"POST","path":"/api/projects","origin":"http://127.0.0.1:3135","secFetchSite":"same-origin","expectedOrigin":"http://localhost:3135",...}
```

`origin` is the address the browser used. `expectedOrigin` comes from `AUTH_URL`, else `NEXT_PUBLIC_APP_URL`. Open the app at `expectedOrigin`, or set `AUTH_URL` to the address you use and restart the stack. `expectedOrigin: null` means `AUTH_URL` is not a full URL: write it with the scheme, for example `https://audit.example.com`. To find the line: `docker compose -f docker-compose.prod.yml logs web | grep origin_check_failed`.

Password sign-in has its own limit, which does not use the IP: 10 attempts for one email in 15 minutes. A successful sign-in resets it. After that, VibeAudit refuses every password for that email, the right one too, until the 15 minutes end. To end the lock at once, set a new password with the command in [Forgotten password](#forgotten-password): it also resets the limit. Someone who knows your email can trigger this on purpose. GitHub sign-in is not affected.

## The Source link

VibeAudit is licensed under AGPL-3.0-only. Section 13 asks you to offer the source to the users of a modified version that you run over a network. Every signed-in page has a **Source** link in its footer. By default it points at this repo. If you change the code, publish your version and set `SOURCE_CODE_URL` to it.

## Update

Back up first ([Back up and restore](#back-up-and-restore)). Then update in this order:

1. Get the new code and build the new images. The running stack keeps serving.

   ```bash
   git pull
   docker compose -f docker-compose.prod.yml build
   ```

2. Start no new audit run, and wait until no run is in progress.
3. Stop the old `web` and `worker`:

   ```bash
   docker compose -f docker-compose.prod.yml stop web worker
   ```

4. Start the new stack:

   ```bash
   docker compose -f docker-compose.prod.yml up -d
   ```

The `migrate` service applies the new migrations before the new `web` and `worker` start. The CLI logins stay.

Steps 2 and 3 matter when a release removes a database column. An old `web` or `worker` that still runs after the migration fails on every read of that table, and an audit run it was working on ends as `FAILED`, with no automatic retry.

An update adds the new audit prompts, but it keeps the text of the prompts that already exist. To replace the text of the shipped prompts with the new version, run the seed in refresh mode, after the `up -d` of step 4 (the `migrate` image holds the prompts):

```bash
docker compose -f docker-compose.prod.yml run --rm migrate node_modules/.bin/prisma db seed
```

This overwrites the name and text of every shipped prompt. It also drops your edits of them. It does not change which prompts are active.

## Upgrade notes

Some releases change the data of an existing instance. Read the note of each release you update across before you start the [Update](#update) steps.

### GitHub access by identity

From the migration `20261206120000_github_access_by_identity`, VibeAudit checks GitHub access with the GitHub account of each user. The migration changes existing data:

- A user keeps one account row per sign-in provider, so one GitHub account per user. The migration stops when a user has two rows for one provider. It then changes nothing.
- The cached repository list of every GitHub App installation is emptied. The next read fills it again with the repos that the owner's GitHub account can see.
- A live project that runs on another user's installation is disconnected, with the reason `INSTALLATION_NOT_OWNED`. Only the owner of an installation audits its repos.
- A project that was disconnected before this release gets the reason `INSTALLATION_REMOVED`.

Before the update:

1. Find the users with more than one account row for a provider. Run this query in `psql` in the `db` service, as the `vibeaudit` user, on the `vibeaudit` database:

   ```sql
   SELECT "userId", "provider", count(*) AS "rows"
   FROM "accounts"
   GROUP BY "userId", "provider"
   HAVING count(*) > 1;
   ```

   No row: go to step 3.
2. For each row of the result, keep one account row and delete the others. Keep the GitHub account that the user signs in with and that can see the repos they audit: VibeAudit checks their repo access with that account. `providerAccountId` is the GitHub user id of the account. On a dev checkout, open Prisma Studio (`npm run db:studio`), open the `Account` model, filter on the `userId` and delete the other rows. On this stack, delete them in `psql`:

   ```sql
   DELETE FROM "accounts" WHERE "id" = '<id of the row you delete>';
   ```

3. List the projects that the migration disconnects, to tell their users. This query is step 3 of the migration as a `SELECT`:

   ```sql
   SELECT i."installationId", i."accountLogin", owner."email" AS "installationOwner",
          p."id" AS "projectId", p."name" AS "projectName", u."email" AS "projectOwner"
   FROM "projects" AS p
   JOIN "github_installations" AS i ON i."id" = p."installationId"
   JOIN "users" AS owner ON owner."id" = i."userId"
   JOIN "users" AS u ON u."id" = p."userId"
   WHERE i."userId" <> p."userId"
     AND p."deletedAt" IS NULL
   ORDER BY i."installationId", u."email";
   ```

4. Update. On this stack, follow every step of [Update](#update): steps 2 and 3 stop the old `web` and `worker` before the migration. On a dev checkout, stop the dev servers and the workers of every checkout that uses the database, then run `npm run db:migrate`.

If the migration stops on duplicate rows, the `migrate` log shows `A user has more than one row in "accounts" for the same provider`, and `web` and `worker` do not start. The migration applied nothing, but Prisma records it as failed and refuses every later run with `P3009`. Do steps 1 and 2, mark the migration as rolled back, then start the stack again:

```bash
docker compose -f docker-compose.prod.yml run --rm migrate node_modules/.bin/prisma migrate resolve --rolled-back 20261206120000_github_access_by_identity
docker compose -f docker-compose.prod.yml up -d
```

On a dev checkout, `npm run db:migrate` asks for a reset after the failure, and a reset deletes all data. Do not reset. Do steps 1 and 2, run `npx prisma migrate resolve --rolled-back 20261206120000_github_access_by_identity`, then run `npm run db:migrate` again.

The GitHub App setting **Expire user authorization tokens** decides how long the GitHub token of a user lives. With it on, the token lives 8 hours and VibeAudit refreshes it. The tokens stored before this release have no refresh token, so each existing user reconnects GitHub once, after the first expiry. With it off, the token works until the user revokes it.

### Sessions bound to the user row

From the migration `20261207120000_user_session_version`, a session cookie carries a session version. VibeAudit compares it with the user row at least every 5 minutes. The migration adds the column `"sessionVersion"` to `users`, with the value 0 for every user. It changes no other data.

- After the update, each user signs in one time again. A cookie issued before the update has no session version, so VibeAudit closes it at its first read.
- The migration must run before the new code. The new code reads the column at each sign-in, so on the old schema nobody can sign in. On this stack, the `migrate` service runs first (see [Update](#update)). On a dev checkout, run `npm run db:migrate` before you start the new code.
- To roll back, go back to the old code only. Keep the column and its values: the old code ignores them. Do not remove the column. A column that you add again starts every user at 0, and a session that a higher version closed works again. If you must remove the column, first make every issued session invalid: change `AUTH_SECRET`. A new `AUTH_SECRET` also makes the stored OAuth tokens unreadable: it derives their key.

### Signed queue jobs

From the release that adds `docs/00_reference/decisions/ADR-21-job-signature-binds-queue-and-name.md`, the signature of a queue job covers the queue name and the job name, not only the job data. Your update crosses this change when your current checkout does not have that file. The new version refuses every job that the old version signed. So the old version must empty its queues before you update.

Before the update, check two keys in `.env.production`. With a wrong value, `web` and `worker` do not start after the update, and their log names the key.

- `AUTH_SECRET` has at least 32 characters and is not a placeholder from `.env.example`: the current one or one from an older release. A new `AUTH_SECRET` signs every user out. It also makes the stored OAuth tokens and the Resend API key saved in Settings unreadable: paste the key again in Settings. Back up before you change it ([Back up and restore](#back-up-and-restore)), so the backup keeps the old `AUTH_SECRET` with the data it encrypted. Then give the three files of that backup new names, for example `vibeaudit-<date>-old-secret.dump`, `.env.production.old-secret` and `vibeaudit-<date>-old-secret.commit`. The backup at the start of [Update](#update) writes the same env file name on any day, and the same dump name on the same day, so it replaces the files that keep the old `AUTH_SECRET`.
- `QUEUE_SIGNING_ENFORCE` is `true`, or the key is commented out: the default is on. Production refuses `false` and a blank value.

A file that `scripts/init-env.sh` made passes both checks.

Then update in a maintenance window:

1. Stop `web`, so nobody starts a new audit run. The app stays offline until step 4 of [Update](#update) starts the new stack.

   ```bash
   docker compose -f docker-compose.prod.yml stop web
   ```

2. Let `worker` finish the jobs in its queues.
3. Count the jobs in the four work queues. The command only reads. `redis-cli` gets the Redis password from the environment of the `redis` service.

   ```bash
   docker compose -f docker-compose.prod.yml exec -T redis sh -c 'for q in audit-runs repo-clone graph-index prompt-generation; do echo "$q wait=$(redis-cli LLEN bull:$q:wait) active=$(redis-cli LLEN bull:$q:active) paused=$(redis-cli HEXISTS bull:$q:meta paused) legacyPaused=$(redis-cli LLEN bull:$q:paused) delayed=$(redis-cli ZCARD bull:$q:delayed) prioritized=$(redis-cli ZCARD bull:$q:prioritized)"; done'
   ```

   The command reads database 0 of the bundled `redis` service, the `REDIS_URL` of the Required table. If your `REDIS_URL` names your own Redis or another database, run the same `LLEN`, `HEXISTS` and `ZCARD` reads on the Redis and the database that it names.

   It prints one line per queue. Every value must be 0. BullMQ 6 keeps waiting jobs in `wait` when a queue is paused. VibeAudit never pauses a queue, and no worker takes the jobs of a paused queue. If `paused` is 1 or `legacyPaused` counts jobs left by an older version, resume the queue with the tool that paused it, then run the command again. If another count is not 0, go back to step 2.
4. Stop `worker`:

   ```bash
   docker compose -f docker-compose.prod.yml stop worker
   ```

5. Run the command of step 3 again.
6. If a count is not 0, a job arrived between steps 3 and 4. Even with `web` stopped, the watchdog of the old `worker` can put a run back on its queue.

   - If `audit-runs` or `prompt-generation` shows an `active` count, a job was running when `worker` stopped. The stop does not release that job. The job keeps its lock for 4 to 8 hours. No worker can take the job in that time. Do not start the old `worker` again. If the lock ends while the old `worker` runs, the old `worker` fails the job and marks its run `FAILED`. Go to step 7, even if other counts are not 0. The jobs of every count then cross the update with the old signature and get the treatment below. When the lock ends, the new `worker` fails the `active` job and ignores its data.
   - If not, start the old `worker` again and go back to step 2:

     ```bash
     docker compose -f docker-compose.prod.yml start worker
     ```

7. When every count is 0, or step 6 sent you here, follow the steps of [Update](#update) with `web` and `worker` stopped. Skip its steps 2 and 3. Steps 2 to 5 here take their place. Update step 2 waits until no run is in progress. After step 6, that wait never ends. The run of the `active` job shows as in progress. Only the new `worker` moves it (see below). The backup and the build of Update run while the app is offline.

The `watchdog` and `retention` queues hold one repeating job each. The new `worker` writes their template again when it starts, with the new signature. At most one watchdog scan and one retention sweep from the old version are refused.

If a run still has an old job after the update, the new `worker` refuses the job and leaves the run as it is. The watchdog puts the run back on its queue with a new signature after its stale window: 10 minutes in a `PREPARING_*` phase, 60 minutes in the other phases. That uses one of the run's three recoveries. A run that has used its three recoveries does not go back on its queue. The watchdog marks it `FAILED` with the error `Watchdog: max retries exceeded`. This can happen to the run of an `active` job from step 6, because that job can come from the third recovery. Start a new audit of that project.

The watchdog covers only the audit runs in progress. A job outside such a run is refused after the update, and nothing puts it back on its queue: the clone of a GitHub project that you created without a first audit or whose source you changed, the index of a graph retry, the prompt step after such an index, and a single-domain re-audit. The refusal changes nothing on the project. After the update, start the step again: a new audit of the project runs the clone, the index and the prompts that it needs, and **Retry indexing** starts a failed index again. A single-domain re-audit can start again when its lock ends, after `AUDIT_ONE_LOCK_TTL_MS` (15 minutes by default). One exception: the re-audit of the `active` job from step 6. Its job id is made of the run and the domain, so a new re-audit of the same domain of the same run gets the same job id. While the old job is in the queue, the queue keeps the old job and adds nothing: the page shows the domain as auditing until the lock of the new re-audit ends, and nothing runs. Start that re-audit again after the new `worker` fails the old job, when the job lock ends (4 to 8 hours). The failed job leaves the queue, and its job id is free.

To roll back across this change, empty the queues first, with the new version running: steps 1 to 6 above. The old version refuses every job that the new version signed. With enforcement on, the old `worker` fails such a job, and the old dead-letter handler marks its run `FAILED`. Start a new audit for a run that ended this way.

### Session cookies with the __Host- prefix

On an https instance (`AUTH_URL` starts with `https://`), these cookies now have the `__Host-` prefix, like the CSRF cookie: the session cookie, the callback-URL cookie, the check cookies of a GitHub sign-in (PKCE code verifier, state, nonce) and the state cookie of the GitHub App setup. Another host on the same domain cannot set or replace a `__Host-` cookie.

- On an https instance, each browser signs in one time again after the update. VibeAudit no longer reads the old `__Secure-vibeaudit.session-token` cookie. The browser drops it when it expires.
- A GitHub sign-in that started before the update fails one time, on http too. Its check cookies had the default Auth.js names (`authjs.state`, `authjs.nonce`, `authjs.pkce.code_verifier`) and now have `vibeaudit.` names. Start the sign-in again.
- On an https instance, a GitHub App setup that started before the update fails with "This setup did not start in this browser": its state cookie has the old name. GitHub may have created the App anyway. Delete it in GitHub → Settings → Developer settings → GitHub Apps, then start the setup again.
- On an http instance, the names have no prefix. The session cookie and the state cookie of the GitHub App setup keep their names, so nobody signs in again.
- The update changes no data and needs no migration.

## Back up and restore

Back up two things: the database and `.env.production`.

```bash
day="$(date +%F)"
(
  umask 077
  docker compose -f docker-compose.prod.yml exec -T db pg_dump -U vibeaudit -Fc vibeaudit > "vibeaudit-$day.dump"
)
cp -p .env.production .env.production.backup
git rev-parse HEAD > "vibeaudit-$day.commit"
```

`day` keeps the date of the backup, so the dump and the `.commit` file get the same name when the dump runs past midnight. `umask 077` makes the dump readable by you only. The parentheses keep the setting in a subshell, so it stops after the dump. Do not run `umask 077` in your own shell: a `git pull` after it writes files that only you can read. The image build copies those files with that mode, and the app in the container cannot read them.

The `.commit` file names the commit you run: the release that made the dump. A restore starts that release first.

Keep `.env.production` with the dump, in a safe place. The data needs it: `AUTH_SECRET` derives the key of the stored OAuth tokens, and `GITHUB_TOKEN_ENCRYPTION_KEY` and `ANTHROPIC_KEY_ENCRYPTION_KEY` decrypt the saved GitHub token and API keys. A dump without its env file loses them.

Redis holds only queues and caches. The CLI logins and the clones can be made again. You do not need to back them up.

To restore a dump, run the block below. The first command reads the whole dump and writes nothing, so a missing, short or damaged dump stops the restore before anything is deleted. Then the block stops `web` and `worker`, makes the database again, empty, and restores the dump into it. This deletes the data that the database has now.

```bash
(
  set -e
  docker compose -f docker-compose.prod.yml exec -T db pg_restore -f /dev/null < vibeaudit-2026-01-31.dump
  docker compose -f docker-compose.prod.yml stop web worker
  docker compose -f docker-compose.prod.yml exec db dropdb -U vibeaudit --if-exists --force vibeaudit
  docker compose -f docker-compose.prod.yml exec db createdb -U vibeaudit -O vibeaudit vibeaudit
  docker compose -f docker-compose.prod.yml exec -T db pg_restore -U vibeaudit -d vibeaudit --exit-on-error --single-transaction --no-owner < vibeaudit-2026-01-31.dump
)
echo $?
```

`set -e` stops the block at the first command that fails. The parentheses keep the setting in a subshell, so a failure does not close your shell. `echo $?` prints the exit code of the block. `0` means the whole dump is in the database. Any other number means a command failed, and its output is above:

- The check of the dump or `stop` failed: nothing changed.
- `dropdb` failed: the database still has the data it had before.
- `createdb` failed: there is no database.
- `pg_restore` failed: the restore stopped at the first error and kept nothing, so the database is empty.

Fix the cause, then run the block again. `dropdb --if-exists` lets it run when there is no database.

Restore the `.env.production` of the same backup. Then start the release that made the dump, the commit in the `.commit` file:

```bash
(
  set -e
  commit="$(cat vibeaudit-2026-01-31.commit)"
  git checkout "$commit"
  docker compose -f docker-compose.prod.yml up -d --build
)
```

The block starts the stack only when the checkout worked, so the stack never runs another release on the restored data.

The dump has the schema of that release, so the code and the data match. Update only after that, with the [Update](#update) steps. Go back to your branch first (`git checkout main`), so `git pull` works.

After the restore:

- A key that you rotated after the backup has its old value again, in the database or in `.env.production`. Rotate it again.
- What you deleted or revoked after the backup is back: connected accounts, deleted projects and disconnected GitHub App installations. Delete or disconnect them again.

## Forgotten password

A self-hosted instance sends no reset email. Set a new password from the command line:

```bash
docker compose -f docker-compose.prod.yml exec worker npx tsx scripts/set-password.ts --email <email>
```

It asks for the new password twice and does not show it. The password needs at least 8 characters and at most 72 bytes (72 plain ASCII characters, fewer with accents or emoji). It also resets the sign-in attempt limit for that email, so the new password works at once. If Redis does not answer, the password still changes: the command prints that the limit was not reset, and the limit ends on its own within 15 minutes.

## Full reset

This deletes every account, project, audit and CLI login.

`down -v` does not remove the two external volumes, so remove them by name:

```bash
docker compose -f docker-compose.prod.yml down
docker volume rm vibeaudit-selfhost_data vibeaudit-selfhost_redis vibeaudit-selfhost_cli-claude vibeaudit-selfhost_cli-codex vibeaudit-selfhost_clones
./scripts/init-env.sh --force
docker compose -f docker-compose.prod.yml up -d --build
```

If you changed `VIBEAUDIT_DB_VOLUME`, `VIBEAUDIT_REDIS_VOLUME` or the project name, use your names. `docker volume ls | grep vibeaudit` lists them. `init-env.sh --force` writes new secrets and creates the two volumes again. Then log in to the CLI again.

## Check the install

`scripts/smoke-docker.sh` builds the images and starts a separate copy of the stack: project `vibeaudit-oss-smoke`, port 3139, its own volumes and a temporary repo. It does not touch your instance.

```bash
bash scripts/smoke-docker.sh
```

It checks that the app is healthy, that the first account is created and a second one is refused, that both images have the CLIs at the pinned versions, that the source mount is read-only, and that a filesystem working copy is built. Pass or fail, it removes its containers, volumes and temporary folder at the end. It does not test the CLI login.

`SMOKE_TMPDIR` sets where the temporary folder goes (default: `$HOME`). Docker must be able to mount it.

`scripts/smoke-backup-restore.sh` runs the blocks of [Back up and restore](#back-up-and-restore) on a separate Postgres: project `vibeaudit-oss-backup-smoke`, its own volumes, only the `db` service, no image build. It does not touch your instance.

```bash
bash scripts/smoke-backup-restore.sh
```

It checks that a short or a missing dump changes no data, that the restore brings back the data of the backup, and that the restore works when there is no database. It does not run the block that checks out the release and starts the stack, because that block builds the images.

Behind a reverse proxy, check one header by hand. Use your public URL:

```bash
curl -sI https://audit.example.com/api/health
```

Run it twice: a proxy cache shows a hit only from the second request on. Both answers have `cache-control: private, no-store`. The second answer shows no cache hit from the proxy:

- no `age:` header with a value above 0. Varnish sends `age: 0` on every answer it did not take from its cache;
- no `cache-status:` header with `hit` in it (RFC 9211, for example the Caddy cache handler);
- no `cf-cache-status: HIT` (Cloudflare);
- no `x-cache-status: HIT` (nginx). nginx sends this header only when its config adds it, so also check that no `proxy_cache` covers `/api/`.

A hit means the proxy stores API responses: turn its cache off for `/api/*`.

## Run the stack from a dev checkout

The dev setup (`docker-compose.yml` and `.env`) and this stack do not share names by default. The dev stack uses the project `vibeaudit-oss` (the folder name) and the volumes `vibeaudit-oss_data` and `vibeaudit-oss_redis`. This stack uses the project `vibeaudit-selfhost` and the volumes `vibeaudit-selfhost_data` and `vibeaudit-selfhost_redis`. The two never share a database, even from one checkout.

Two more points:

- Compose reads a `.env` in the repo root for `${…}`, and it wins over `.env.production`. Pass `--env-file .env.production` so the dev values stay out. Use the flag on every later command (`exec`, `logs`, `down`).
- The dev app and this stack both use port 3135 by default. When the dev app runs, give the self-hosted stack another port:

```bash
VIBEAUDIT_PORT=3136 ./scripts/init-env.sh
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
```

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `couldn't find env file` or `stat …/.env.production: no such file or directory` | `.env.production` is missing. Run `./scripts/init-env.sh`. |
| `set FS_PROJECT_ROOT (run scripts/init-env.sh)` | `FS_PROJECT_ROOT` is empty for compose. A dev `.env` next to the compose file usually sets it to `""`, and it wins over `.env.production`. Pass `--env-file .env.production`. If `.env.production` has it empty too, set it there to the absolute path of your repos folder. |
| `external volume "vibeaudit-selfhost_data" not found` | Run `./scripts/init-env.sh`. It creates the missing volumes. |
| `migrate` fails with `password authentication failed` | The database volume was created with another password, usually after `init-env.sh --force`. Restore the old `.env.production`, or remove the volume ([Full reset](#full-reset)). |
| An audit fails at once with a CLI login error | Log in again: `exec worker claude auth status`, then `claude auth login`. |
| `Path ... resolves outside the filesystem project root` | The project path is not inside `FS_PROJECT_ROOT`. |
| The audit does not see your latest change | Commit it. For a git repo, only the committed state of the project's branch is audited. |

Logs: `docker compose -f docker-compose.prod.yml logs -f worker` (or `web`, `migrate`).

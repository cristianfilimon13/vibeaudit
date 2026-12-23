# ADR-20 — npm installs run from a lockfile, without install scripts

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

The image installed the two agent CLIs (`@anthropic-ai/claude-code`, `@openai/codex`) with `npm install -g`, as root. A build `ARG` pinned only the top-level version. The transitive packages had no pin and no integrity hash, and each package could run its install script as root at build time. The app's own install in the image already ran from `package-lock.json` with `--ignore-scripts`. CI did not: it ran plain `npm ci`, so each of about 1170 packages could run a script there. The project has one maintainer who pushes to the main branch without pull requests.

## Decision

- Every npm install in the image and in CI is `npm ci` from a committed lockfile, with `--ignore-scripts`.
- The agent CLIs have their own manifest and lockfile. The image installs them from it into a fixed directory on `PATH`. The version is in the manifest only; the build `ARG`s go away.
- A script that a package needs runs as an explicit, named step: `prisma generate`, the install step of Claude Code, and `npm rebuild better-sqlite3` in the CI jobs that open SQLite.
- CI runs `npm audit signatures`.
- The image copies `.npmrc` before every `npm ci` of the app, so the install has the same settings as in a checkout.
- There is no Dependabot config and no `npm audit` gate. Advisories come from the GitHub alerts.

## Consequences

- A CLI bump is one commit: the new version and the regenerated lockfile. The diff shows every transitive package that changed.
- A new dependency that needs its install script fails in the open, with a missing binary. Someone then adds a named step for it.
- `npm audit signatures` can fail a push for a registry problem that has no relation to the change. There is no automatic bypass.
- Some downloads stay outside lock integrity: the Alpine packages (Alpine removes old revisions, so a version pin breaks the build; the base image is pinned by digest), the Prisma engines (the checksum comes from the same host), the prebuilt `better-sqlite3` binary in CI, and Google Fonts at build time. `SELF-HOSTING.md` lists them.
- The Claude CLI keeps `DISABLE_AUTOUPDATER=1`. The version in the container is the version in the lockfile.
- A bot that opens update pull requests does not fit a flow without pull requests. The maintainer reads the alerts and makes the bump.

## Detail

The code: `Dockerfile`, `.github/workflows/ci.yml` and `scripts/smoke-docker.sh` (it compares the CLI versions in the image with the pinned ones).

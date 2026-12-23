# Security policy

## Report a vulnerability

Report it privately, through GitHub private vulnerability reporting:

1. Open the **Security** tab of [the repository](https://github.com/cristianfilimon13/vibeaudit).
2. Click **Report a vulnerability**.

The direct link is <https://github.com/cristianfilimon13/vibeaudit/security/advisories/new>.

Do not open a public issue, pull request or discussion for a vulnerability. Only you and the maintainers see the private report. We answer, fix and publish the advisory in that thread.

A useful report has:

- the version or commit you tested;
- what an attacker can do, and what access they need first;
- the steps to reproduce it, or a proof of concept;
- the files or the route, if you know them.

## Supported versions

We fix vulnerabilities in the latest release. Update to it before you report, if you can.

## Scope

In scope: the code in this repository, the Docker images that the Dockerfile builds, and the self-hosted stack in `docker-compose.prod.yml`.

Out of scope:

- bugs in the Claude CLI, the Codex CLI, GitHub or another third-party service; report those to their owners;
- a setup that ignores [SELF-HOSTING.md](./SELF-HOSTING.md), for example the web port open to the internet without TLS;
- the findings VibeAudit reports on your own code.

## How VibeAudit handles your code

- The stack mounts your source folder read-only. For a git repo, the audit works on a copy of the committed state of the project's branch. A folder without `.git` is copied whole, minus `node_modules/`: every file in it, a local `.env` too, is in the copy that the engine reads.
- Postgres and Redis are on an internal Docker network, with no published port. The web port binds to `127.0.0.1` by default.
- The audit engine sends the code it reads to its provider: Anthropic for the Claude engines, OpenAI for the Codex CLI, OpenRouter for the OpenRouter engine.
- VibeAudit redacts detected secrets in the findings (known API key prefixes, AWS `AKIA`/`ASIA` and Stripe `sk_live_`/`rk_live_` included; `*SECRET*=`-style assignments, with the value bare or between quotes; credentials in connection strings) before the first database write. The detection is pattern-based, so it misses secrets outside those patterns, for example hardcoded passwords and secrets under a lowercase name.
- A saved GitHub token or Anthropic API key is encrypted at rest (AES-256-GCM, with the key from `.env.production`).

Treat every audited repo as untrusted input. A file in the repo can contain instructions that try to steer the audit. With `ALLOW_SIGNUP=true`, any user can submit code for the instance's CLI to read under the [shared CLI login](./SELF-HOSTING.md#audit-engines-and-the-cli-login).

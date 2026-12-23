# ADR-23 — Containers run without root and without capabilities; no secret in a command line

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

The production Compose stack ran every container with the default Docker capability set. The migrate container ran as root. Redis took its password as a command-line argument, and any user on the host can read the arguments of a process. Web and worker already ran as uid 1001.

## Decision

- Every stage of the image that runs as a container has a non-root `USER`: web, worker and migrate.
- Every service in the production stack has `cap_drop: [ALL]` and `no-new-privileges`. The database and Redis images start as root and step down to their service user, so they get back only the capabilities that their entrypoint needs.
- The Compose stack passes no secret as a command-line argument. Redis gets `requirepass` as a config line on stdin, and refuses a password with a line break. Redis stays PID 1, so it receives the stop signal and saves its state.
- Not done, by owner decision on 2026-12-09: a read-only root filesystem, and one env file per service.

## Consequences

- A new service in the stack starts from the same defaults. A test on the Compose file fails without them.
- A process that needs a capability fails at start. The Docker smoke test starts the whole stack and shows that. It does not run a real audit, so a capability that only an audit needs shows later.
- The capability set of the database and of Redis is confirmed by the smoke test, on empty volumes. A volume with files of another owner can need more.
- The root filesystem stays writable. Next.js, the agent CLIs, Opengrep and tsx write in different places, and a wrong tmpfs list fails only on a real audit.
- Web and worker share one env file. The worker uses `AUTH_SECRET` to decrypt stored tokens, so a split would not take that secret away from the worker. The CLI processes that the worker starts get an allowlisted environment (ADR-08).
- The password of Redis is still in the environment of its container. Only the same uid and root can read that.
- The rule covers the commands that Compose starts, not the processes that the app starts. `prisma migrate deploy` gives the database URL to the Prisma schema engine as an argument, so another user on the host can read it with `ps` while the migration runs. How git gets the GitHub token is the subject of ADR-03.

## Detail

The code: `Dockerfile`, `docker-compose.prod.services.yml` and `scripts/smoke-docker.sh`.

# ADR-22 — Production refuses example secrets and a queue without signature enforcement

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

`validateEnv` accepted any non-empty `AUTH_SECRET`. The example env file ships a placeholder for it, and an operator can copy that file by hand instead of running `scripts/init-env.sh`. Earlier releases shipped another placeholder, 36 characters long, and env files copied from them still exist. `AUTH_SECRET` signs the session JWT, and the keys that encrypt stored tokens come from it. `QUEUE_SIGNING_ENFORCE` is on by default, but a blank value parses as off, and the example file shipped it off. Production already refused the development queue secret.

## Decision

- In production, `validateEnv` refuses an `AUTH_SECRET` shorter than 32 characters, and it refuses every placeholder the example file has shipped: the current one and the older ones.
- The current placeholder is one exported constant. A test checks that the example file holds exactly that value. The older placeholders are a list beside it.
- In production, `validateEnv` refuses `QUEUE_SIGNING_ENFORCE` when it is off, written or blank.
- The error message names the variable.
- The rules are in the production block of the schema, next to the refusal of the development queue secret. Development and test do not change.
- `booleanFromEnv` keeps its meaning: a blank value is off.
- The example file ships enforcement on.

## Consequences

- An instance with a short secret or with enforcement off does not start after the upgrade. An env file made by `scripts/init-env.sh` passes.
- Production has no off switch for job signing.
- A new secret that has a placeholder in the example file follows the same pattern: a constant, a production refusal, and a test against the example file. A placeholder that changes moves its old value to the list of older ones.
- A blank value is not "unset" for a boolean switch. To change that would turn on the switches that are on by default, such as `ALLOW_FILESYSTEM_PROJECTS`.
- The 32-character minimum applies in production only. The two encryption modules keep their own length check where they use the secret.

## Detail

The code: `src/lib/env.ts` and `scripts/init-env.sh`.

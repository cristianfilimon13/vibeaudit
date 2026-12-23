# ADR-13 — Secret redaction runs in linear time, with documented length limits

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

`redactSecrets` runs on model output, static-analyzer evidence and log text before any of it is stored. Its env-assignment and connection-string patterns backtracked quadratically: about 18 s and 30 s on a 256 KiB file of repeated `TOKEN` or `a://`. One file in an audited repository could block the shared worker.

## Decision

- The fix lives in `redactSecrets`, the single source of the patterns.
- Only the parts that backtrack get a bound: up to 128 name characters on each side of the env keyword, a scheme of 1–32 letters, and a URL userinfo of 1–512 characters.
- The env value, the URL host and the API-key body stay unbounded. Each is the last part of its pattern and matches in linear time, so no secret is cut in half.
- The limits count the text as written. Every pattern runs on the original text, and the masks apply in one pass (`findSecretMasks`, `applyMasks`); the logger's email and Bearer patterns do the same. With one pass after another, a mask changes what the next pattern sees: it can grow a userinfo inside the bound past it, or cut a secret so the next pattern masks only part of it. Overlapping masks merge into one. The env placeholder check (`example`, `changeme`, `your-`) reads the value with the API-key and connection-string spans masked, so a placeholder word inside another secret does not exempt the whole value.
- The logger's email scan is linear too (`findEmails` in `src/lib/logger.ts`). As one regex, `[a-zA-Z0-9._%+-]+@…` retries every start inside a long run of local-part characters: about 17 s on a 200 000-character value with no `@`. The scan tries each run of local-part characters once and reads the domain once after each `@`, with the same matches.
- A cut at a character position comes only after redaction (`redactThenCap`). The logger is the one exception: it cuts a value over 256 000 characters before redaction, on the last whitespace of the window. No at-rest pattern crosses whitespace. The logger's Bearer pattern does, between the label and the token, and a cut there drops the token whole with the tail.
- Static-analyzer evidence is capped at 8 000 characters, after redaction.

## Consequences

- Redaction of a 256 KiB adversarial text takes milliseconds.
- An env name longer than 128 characters on one side of the keyword, or a connection-string userinfo (user and password) longer than 512 characters, is not redacted. The limit is documented with the other redaction limits.
- A new pattern must keep every repeated group bounded or last. The limit tests (128/129, 32/33, 512/513) catch a removed bound on the current patterns. A new pattern needs its own test with repeated input: the existing inputs do not exercise it.

## Detail

The redaction rules and their limits: the secrets section of `CLAUDE.md` and `ARCHITECTURE.md`.

# ADR-33 — Secret redaction covers quoted values and AWS and Stripe keys, not lowercase names

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

`redactSecrets` masks keys with a known prefix, env assignments and connection strings (ADR-13). It missed three common forms: a quoted value (`API_KEY="…"`), an AWS access key (`AKIA…`, `ASIA…`) and a Stripe live key (`sk_live_…`, `rk_live_…`). A test pinned the quoted value as a known limit. The audit also proposed lowercase names (`api_key = "…"`) and an entropy check. Redaction is lossy: a false positive destroys the evidence for good.

## Decision

- Mask a quoted value (`"…"` or `'…'`) after an UPPERCASE name that contains a keyword. The value has at most 512 characters.
- Mask `AKIA` or `ASIA` followed by 16 uppercase letters or digits.
- Mask `sk_live_` and `rk_live_` keys.
- Check the complete File field before stripping quotes or splitting on delimiters. For a detected secret, omit the path and retain `pathRedacted` and a SHA-256 digest to distinguish findings without storing the original path.
- The rules of ADR-13 stay: linear time, a bound on every repeated group, every mask found on the original text and applied in one pass.
- The placeholder values (`example`, `changeme`, `your-`) stay unmasked.
- Forward only. Stored findings are not reprocessed.

Rejected: lowercase names, because they match ordinary code; an entropy check, because it matches hashes and ids, and a false positive cannot be undone.

## Consequences

- Quoted secrets and AWS and Stripe keys no longer reach the database in cleartext.
- A quoted test value (`API_KEY="test-value"`) is masked for good unless it is a known placeholder.
- A secret under a lowercase name or in an unknown format is still missed. The docs list what the redaction covers.

## Detail

Extends ADR-13. The coverage list: the secrets section of `CLAUDE.md`, `README.md`, `SECURITY.md` and the header of `src/lib/audit/secret-redaction.ts`.

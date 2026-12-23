# ADR-01 — A domain's match is stored per pair of results

- **Status:** Accepted
- **Date:** 2026-11-30

## Context

A single-domain re-audit replaces the domain's result in the same run. The auditor rewords and regroups the findings: in dev, 19 findings became 11, and none of them matches on file + title. The lineage of comparative runs (`FindingLineage`) is unique on `(projectId, lineageKey)`, a deterministic hash, and it matches strictly one to one. The Redis cache of the semantic match expires after 30 days.

## Decision

The match between two results of the same domain lives in the `DomainResultMatch` table, unique on `(newerResultId, olderResultId)`, with the pairs in Json. One LLM call per pair of results produces the mapping: several older findings can match one newer finding (N:1). The call goes through `sendQualityPrompt`, is recorded in `ApiUsage` with kind `DOMAIN_MATCH`, and is capped by `AUDIT_RECONCILE_MATCH_BUDGET_USD`. A response with an unknown alias, or with an older finding used twice, is rejected whole.

## Consequences

- A merge no longer shows as *Fixed*. A split (one older finding → several newer ones) leaves the extra pieces in *New*.
- One call per pair of results instead of one per finding: cheaper on the API, and a single subprocess on the CLI.
- A stored match does not expire. A retry rewrites the row in place; the row has no `deletedAt`.
- The lineage of comparative runs stays unchanged. The project now has two matching engines, with different prompts: one across runs, one across the results of the same run.
- Above 150 visible findings on one side, matching does not run, and the comparison shows the two lists side by side.

## Detail

The code: `src/lib/audit/domain-match/` (`service.ts`, `prompt.ts`, `parse.ts`).

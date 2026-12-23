# ADR-40 — Every quality phase has a call cap on every engine

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

Three phases make one model call per batch or per finding: the reviewer in refinement, the semantic match in reconcile, and the rescan. Each one had a USD budget (`AUDIT_REFINEMENT_REVIEWER_BUDGET_USD`, `AUDIT_RECONCILE_MATCH_BUDGET_USD`, `AUDIT_RECONCILE_RESCAN_BUDGET_USD`). The budgets applied only to calls billed on the instance key. On a CLI engine or on a BYOK key, nothing bounded the number of calls, so one phase could hold the single worker for hours. `CLAUDE.md` said the budget bounds the calls on every path, which was not true.

## Decision

- Each of the three phases has a cap on the number of calls in one run, on every engine: reviewer 50 calls (500 findings), rescan 50 calls, semantic match 100 calls.
- The caps are environment variables with these defaults, next to the USD budgets.
- At the cap, the phase stops the same way as when its budget runs out, with its own diagnostic: the reviewer marks the refinement `PARTIAL_FAILED`, the semantic match leaves the remaining rows unmatched, the rescan keeps the default verdict for the remaining targets.
- The USD budgets stay. They apply to the instance key only. With the default values, the budget stops a phase before the call cap does.

## Consequences

- A CLI or BYOK run has a bounded refinement and reconcile time.
- A very large CLI run can be cut. The diagnostic shows it, and a super-admin can run the refinement again.
- The caps are set from the size of a normal run, not from production data. The operator can raise them.

## Detail

Refinement and reconcile: the "Audit refinement pipeline" section of `CLAUDE.md` and `docs/00_reference/RUN-LIFECYCLE.md`. The code: `src/lib/audit/refinement/reviewer/budget.ts`, `src/lib/audit/refinement/rules/reviewer/review-findings.ts`, `src/lib/audit/lineage/match-semantic.ts`, `src/lib/audit/rescan.ts`.

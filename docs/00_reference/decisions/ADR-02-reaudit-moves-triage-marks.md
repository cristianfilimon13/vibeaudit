# ADR-02 — A single-domain re-audit moves triage marks through the semantic match

- **Status:** Accepted
- **Date:** 2026-11-30
- **Amended by:** ADR-25 (a mark moves only between findings in the same file)

## Context

A single-domain re-audit writes new findings, all *Open*. Before this decision, the *Accepted risk* and *False positive* marks moved to new findings only in comparative runs, through reconciliation, and only on the deterministic key. After every re-audit the user redid the triage by hand, and the grade counted findings they had already accepted as active. The semantic match can be wrong, and a mark moved by mistake takes a real problem out of the grade.

## Decision

The re-audit's "Matching findings" step moves the marks from the replaced result to the matched new findings, under these rules:
- only onto a new finding with `status: OPEN`, through an `updateMany` guarded on the status; a status the user set is never overwritten, and *Fixed* is never touched;
- only when every matched older finding carries the same mark; for *Accepted risk*, the same `acceptedRiskId`, on a live `AcceptedRisk` that has not expired;
- only on a match the re-audit created (`trigger: REAUDIT`), and once (`marksMovedAt`); a match requested from the comparison page moves nothing;
- the new finding keeps the origin in `markMovedFromId`, and the UI shows it while the status equals the origin's (for *Accepted risk*, also the same `acceptedRiskId`); any change of the status or of the accepted risk clears `markMovedFromId`.

A moved *False positive* stays visible, in the `falsePositive` tier. Cross-run reconciliation hides it. Kill switch: `AUDIT_DOMAIN_MATCH_ENABLED=false`.

## Consequences

- Triage survives consecutive re-audits, and the live grade reflects the moved marks at once, with no grade rewrite.
- A wrong match can hide a problem from the grade. The origin shown on the finding makes the mistake visible, and the user undoes it through the status.
- The code that changes a finding's status now has one more automatic writer. Every new status path must respect the same guard: only `OPEN`, never `FIXED`.
- Re-audits from before this change get no marks moved retroactively.

## Detail

The code: `src/lib/audit/domain-match/move-marks.ts` and the matching step in `runSingleDomain` (`src/lib/audit/runner.ts`).

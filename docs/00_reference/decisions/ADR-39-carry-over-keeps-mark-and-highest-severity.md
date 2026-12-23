# ADR-39 — A carry-over keeps the triage mark and the highest severity

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

A comparative run copies the still-present findings of the previous run forward and hides the fresh rows that match them. Two things got lost on the way:

- The copy took the raw `severity` of the previous row and dropped its `reviewedSeverity`. A finding that the reviewer had lowered went back up. A fresh row that the auditor rated higher was hidden, so the higher rating disappeared.
- A fresh row that matched a previous `FALSE_POSITIVE` was only hidden, and one that matched an `ACCEPTED_RISK` without a risk entity too. Its status stayed `OPEN`. The next comparative run builds its suppression set from the previous run's marks, did not find it, and showed the finding as `NEW`. The mark lasted one run.

## Decision

- Compare the effective severity (`reviewedSeverity ?? severity`) of the previous finding and each fresh match. The copy keeps the previous wording and raw severity. Its `reviewedSeverity` reflects the highest effective severity in the group.
- Reconciliation uses the shared grade filter (`GRADE_BEARING_FINDING_WHERE`) when it recomputes scores.
- A matching fresh finding stays visible with its inherited `FALSE_POSITIVE` or `ACCEPTED_RISK` status. As in ADR-02, `markMovedFromId` points to the previous finding.
- A mark can move only to an `OPEN` finding. The normalized key selects candidates. Their stored file paths must match exactly. If both paths are absent, the categories must match. The candidates at that location must agree on the mark and, for an accepted risk, its risk ID.

## Consequences

- A triage mark lasts across any number of comparative runs.
- A higher rating by the auditor is never hidden by a carry-over. When the reviewer did not reach the fresh row (budget or call cap), a lowered severity can go back up. That is the safe direction for an audit.
- A wrong lineage match can put a mark on another finding. `markMovedFromId` shows where the mark came from, and the user can change it.

## Detail

See the [run lifecycle](../RUN-LIFECYCLE.md), `src/lib/audit/lineage/reconcile.ts` and `src/lib/audit/lineage/reconcile-scoring.ts`. Related decisions include ADR-02 and ADR-25.

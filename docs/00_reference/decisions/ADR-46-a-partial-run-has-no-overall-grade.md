# ADR-46 — A partial run has no overall grade

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The overall grade of a run is the grade of its worst domain. A run completes when at most half of its domains failed, so a completed run can lack results. The finalize step counted the result rows that existed, not the domains the run set out to audit: a domain that left no row disappeared from the count. Each surface then showed a grade computed on the domains that happened to have rows, and the project took that grade as its own.

## Decision

The domains of a run are the distinct domains of `AuditRun.phasePlan`, plus the domain of any live result outside the plan. A run without a valid plan uses the domains of its live results; runs from before the plan column (2026-11-25) keep their grades this way.

Coverage is complete when the run has at least one domain and every domain is `EVALUATED` ([ADR-45](ADR-45-one-rule-says-when-a-domain-result-is-valid.md)). A `COMPLETED` run without complete coverage is a partial run.

- A partial run has no overall grade, no overall score and no overall cleanup effort, live or stored. `AuditRun.overallGradeRefined` stays null. Its valid domains keep their own grades.
- One function computes the overall grade. Finalize, refinement, reconcile re-scoring and the single-domain re-audit all call it.
- Readers apply the coverage at read time too, because older runs stored a grade under the old rule.
- The existing failure threshold counts the domains of the run: more than half not `EVALUATED` fails the run. A run with no domain fails.
- Every surface that shows the run says the coverage and names the domains that were not audited: the pages, the API, the completion email and each export file.

## Consequences

A grade always covers every domain the run set out to audit. A single failed domain removes the grade of the project until that domain is audited again, and the run leaves a gap in the score trend; this cost is accepted. A run without a plan cannot show a domain that left no row.

The alternative was a grade over the valid domains with a "partial" label. It was rejected: the worst domain can be the one that failed, so that grade can be better than the truth.

## Detail

See the [audit lifecycle](../RUN-LIFECYCLE.md), `src/lib/audit/run-coverage.ts` and `src/lib/audit/run-overall-grade.ts`.

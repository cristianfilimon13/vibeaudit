# ADR-45 — One rule says when a domain result is valid

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

A failed domain got grade A and 95/100 in the export. The grade code received only result ids, so it could not tell a failed domain from a clean one. Three different failure tests existed: the exact placeholder test in `isFailedDomainResult`, a loose `includes("Audit Failed")` test in the runner and in the run page, and `gradeRefined ?? grade` in the resume gate. A successful report that quoted the failure text counted as failed. Refinement gave a failed domain a grade when it had static findings, and the reconcile re-score did the same when it had carried-over findings.

## Decision

One classification decides the state of a domain in a run. Every reader and every writer of a grade uses it.

- The result of a domain is its newest live `AuditResult` in the run.
- `EVALUATED`: the result has a grade (`gradeRefined ?? grade` is not null), and it is not true that `grade` is null and `findingsCompleteAt` is null.
- `FAILED`: the domain has a live result that is not `EVALUATED`. `isFailedDomainResult` supplies only the public reason.
- `MISSING`: the run expected the domain and it has no live result.

Only an `EVALUATED` result has a grade, a score and a cleanup effort. The stored `gradeRefined`, `scoreRefined`, `cleanupEffort` and `refinedSeverityCounts` stay null on a result that is not `EVALUATED`, also when it has static findings or findings carried over from the previous run. The resume gate of [ADR-44](ADR-44-resume-from-persisted-audit-progress.md) keeps a domain only when it is `EVALUATED`.

The grade functions take the state as a required input, so a caller cannot leave it out.

## Consequences

The rule reads four small columns and no report text, so the list pages can apply it without loading `markdownRaw`. A report that quotes the failure text stays a success. A legacy result that was never parsed and never certified reads as `FAILED`, which is the safe side. A missing grade is `null` on every surface; no surface turns it into a number.

The rule depends on the write contract: a result that must not be graded has `grade = null` and `findingsCompleteAt = null`, and a success certifies `findingsCompleteAt` in the transaction that writes its findings. Old data can read wrong in both directions. A failed result that the `findingsCompleteAt` backfill migration certified reads as `EVALUATED`. A new-format success from before that migration that was never refined has no certification and reads as `FAILED`.

## Detail

See `src/lib/audit/run-coverage.ts`, `src/lib/audit/domain-failure.ts`, `src/lib/findings/live-grade.ts` and [ADR-46](ADR-46-a-partial-run-has-no-overall-grade.md) for the run-level rule.

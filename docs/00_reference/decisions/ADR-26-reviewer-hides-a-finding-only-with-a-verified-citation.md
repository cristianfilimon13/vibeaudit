# ADR-26 — The reviewer hides a finding only with a verified citation

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

The refinement reviewer gives each selected finding a verdict: `VERIFIED`, `CONTRADICTED` or `UNCERTAIN`. A `VERIFIED` verdict counts only when its citation is found in the snippet. A `CONTRADICTED` verdict hid the finding with no check. An `UNCERTAIN` verdict on a finding without a quality status set `WEAK_EVIDENCE` and hid it too. The reviewer reads code from the audited repository, so a comment in that code can steer it. One steered answer hid a HIGH or CRITICAL finding, and the grade dropped it.

## Decision

- A `CONTRADICTED` verdict needs a citation found in the snippet, with the same check as `VERIFIED`. Without one, the verdict becomes `UNCERTAIN`.
- `UNCERTAIN` never sets a quality status. A finding that the deterministic rules did not mark keeps its visibility. A HIGH or CRITICAL finding selected only for its severity stays visible.
- `UNCERTAIN` on a finding that the deterministic rules already marked `WEAK_EVIDENCE` changes nothing: the finding stays hidden.
- `reviewerVerdict` stores the verdict after the check, as for `VERIFIED` today.

A finding is hidden from the report only on deterministic evidence: the `WEAK_EVIDENCE` rules, or a reviewer citation that the code found in the snippet.

## Consequences

- Text in the audited repository can no longer hide a finding by steering the reviewer to a bare verdict.
- More HIGH and CRITICAL findings stay visible, and grades can fall after the release. A comparative run across the release shows them as new findings. The release notes describe this as a rule change.
- The help page, `BUSINESS_RULES.md` and `RUN-LIFECYCLE.md` describe the new rule.
- Old runs keep their grades. A refinement rerun applies the rule to an old run. The reviewer cache key changes in the same release (ADR-35), so a cached `CONTRADICTED` verdict without a citation is not reused.

## Detail

The rule: `docs/00_reference/BUSINESS_RULES.md` and the refinement step in `docs/00_reference/RUN-LIFECYCLE.md`. The code: `src/lib/audit/refinement/reviewer/client.ts` and `src/lib/audit/refinement/rules/reviewer/review-findings.ts`.

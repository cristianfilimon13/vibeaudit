# ADR-49 — The import keeps findings that have different IDs

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The import removed findings in two silent steps. `dedupeFindings` dropped a finding when an earlier one had the same ID, or the same severity, title and file. The surrogate fingerprint is `sha256(auditResultId + source + filePath + title)`, so `dedupeFindingRowsBySurrogate` merged two findings with the same title and file into one row and kept the most severe. A model that reports the same problem at two places in one file, under two IDs, lost one of them. No count recorded the loss.

## Decision

The LLM import merges only exact duplicates: the same ID, the same normalized title and the same file. It counts each one.

- The same ID with another title or another file: both findings stay.
- Different IDs with the same title and file: both findings stay. The first keeps the fingerprint formula above. The later one, whose base fingerprint is already taken in the same result, gets `sha256(auditResultId + source + filePath + title + findingRef)`.
- Findings with no ID, from the legacy formats, merge on title and file as before, and the import counts them.

Existing rows keep their fingerprints. The unique index `findings_live_fingerprint_key` does not change. `dedupeFindingRowsBySurrogate` stays for Checklist Mode. Static findings have their own duplicate check.

## Consequences

A successful write stores every finding that the import prepared, or nothing. It does not prove that the report was complete: a title that the parser did not import is not in that count. [ADR-47](ADR-47-domain-certified-only-with-proof-of-a-complete-answer.md) adds that check, before the domain gets its certificate.

A report can now show two rows with the same title and file. When they also share the line, the `dedupe` phase of the refinement hides one as `DUPLICATE`, with a visible reason.

The lineage key is still `domain | file | title`. A comparative run carries such a pair forward as one copy, at the highest severity ([ADR-39](ADR-39-carry-over-keeps-mark-and-highest-severity.md)). To change that needs a new lineage identity and is outside this decision. Two live findings with one lineage key were possible before; they are now more frequent, so the reconcile step and the single-domain match need tests for that state.

The operator script `scripts/reparse-llm-findings.ts` uses the same identity and the same fingerprints as the import. It recovers a finding that shares its title and file with a stored row and has another ID. One stored row stands for one finding of the report. Older imports kept the bold marker or the separator of a compact line in the title, so the script also compares the stored title without them, after every exact match. A collision there is a loud unique-index error, not a silent merge.

## Detail

See `src/lib/audit/fingerprint.ts`, `dedupeFindings` in `src/lib/audit/parser.ts` and `src/lib/audit/lineage/reconcile.ts`.

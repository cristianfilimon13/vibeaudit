# ADR-25 — A moved triage mark needs the same file

- **Status:** Accepted
- **Date:** 2026-12-09
- **Amends:** ADR-02

## Context

ADR-02 moves an *Accepted risk* or *False positive* mark from an older finding to a newer one through the semantic match of a single-domain re-audit. The match is model output, and the model reads the audited repository, which is untrusted input. The move step reads only the ids, the status and the accepted risk of the pair. Nothing deterministic checks that the two findings describe the same code. A wrong or steered match takes a real problem out of the grade.

## Decision

- A mark moves only when the older and the newer finding have the same `filePath`, both not null, as the parser stored it.
- When both findings have no `filePath`, their categories must match. If normalization retained a `rawPathClaim`, both findings must have the same claim.
- A path omitted for redaction blocks the transfer. Its digest keeps findings distinct across runs but cannot authorize a move.
- A pair with one `filePath` null and the other not null moves no mark.
- The match pair is still saved. Only the mark stays where it is.
- Every rule of ADR-02 stays: only onto `OPEN`, never `FIXED`, a unanimous mark, `trigger: REAUDIT` only, once per match (`marksMovedAt`), the origin in `markMovedFromId`.
- The rule applies to new moves only. Marks that already moved stay.

## Consequences

- A steered match cannot move a mark onto a finding in another file.
- A rename, or a refactor that moves the code to another file, between two re-audits moves no mark. The user marks the newer finding again.
- Two different problems in the same file can still swap a mark through a wrong match. The origin shown on the finding (ADR-02) stays the way to see and undo it.

## Detail

The code: `src/lib/audit/domain-match/move-marks.ts`.

# ADR-42 — A re-check closes a finding only with a verified quote

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

A re-check (`rescanFindings`) asks a model whether each finding is still in the code. A `FIXED` verdict closed the finding with no check, and `FIXED` is a locked terminal state. The model reads the audited repository, so a comment in that code can steer it to a bare claim. A `"file removed"` quote on an invented path closed a finding whose file still holds the problem. A mark that the user set while the re-check ran could also be overwritten.

## Decision

- A `FIXED` verdict passes only when its quote, with whitespace normalized, is not empty and appears in the cited file. The file is read realpath-contained in the repository (ADR-11).
- A `"file removed"` quote passes only when the cited path is the finding's own file, stays inside the repository, and nothing exists at it. The path must name one file: whitespace or `* ? { } # , ;` in it fails the check.
- A verdict that fails the check becomes `STILL_PRESENT` with LOW confidence, and the reason is added to `reasoning`.
- The status write carries the status of each finding as the re-check read it. A finding whose status changed during the re-check is not overwritten.

## Consequences

- Text in the audited repository can no longer close a finding through a bare `FIXED` verdict.
- A wrong check errs toward `STILL_PRESENT`. Another re-check, or a manual close, repairs it.
- A real file with a space in its name that was deleted does not close through `"file removed"`; the user closes the finding manually.
- Each cited file is read once and dropped before the next file, so memory holds one file's text at a time.

## Detail

The code: `verifyFixedVerdicts` in `src/lib/audit/rescan.ts`, the per-finding `expectedStatus` in `src/app/api/runs/[id]/rescan/route.ts` and `src/lib/findings/bulk-actions.ts`. The path rule: ADR-11.

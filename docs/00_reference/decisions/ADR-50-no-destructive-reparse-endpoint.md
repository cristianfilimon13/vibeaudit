# ADR-50 — No destructive reparse endpoint

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

`POST /api/runs/[id]/reparse` parsed the stored `markdownRaw` again. For each result with no stored grade whose text held a grade, it soft-deleted every live finding of the result and wrote the parsed ones as new rows. The soft-delete included the static findings and the findings that the user had triaged, so their marks left the report. The route also wrote the legacy `grade` column. On a report in the current format it replaced no findings, because that text holds no grade, but it still calculated the grade of the run again and wrote it. The route had no caller in the UI and no page in the docs. A parser fix would have made it a second, untested path that rewrites certified results.

## Decision

The app has no HTTP endpoint that parses a stored report again and replaces its findings. The route and its tests are removed.

A stored report is recovered only with the operator script `scripts/reparse-llm-findings.ts`. The script is additive: it adds the findings that are missing and deletes nothing. Its default is a dry run. It writes to one result at a time, under a lock on that result, so it adds nothing to a result that a new audit replaces.

A result changes only through a new audit of the domain. That path keeps the previous result until the new one is certified ([ADR-47](ADR-47-domain-certified-only-with-proof-of-a-complete-answer.md)).

## Consequences

No request from a browser can remove triaged findings or static findings from a report. The parser has one writer path to protect: the runner.

A parser fix does not reach old results from the UI. An operator runs the script, or the user audits the domain again and pays for it. The script uses the same parser, so it gets every parser fix.

A request to the removed path gets `404` with a session and the login redirect without one.

## Detail

See `scripts/reparse-llm-findings.ts` and `scripts/README.md`.

# ADR-47 — A domain is certified only with proof of a complete answer

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The runner graded a domain from the list of findings that the parser returned. An empty list gives grade A. Two defects reached that grade with no real evidence. A parser defect dropped 31 findings from two reports, and both domains got A. An answer that stopped at the turn limit set `exhaustedMaxTurns`, but the runner computed the grade before it logged the warning. The adapters did not report how the answer ended: `claude_api` never read `stop_reason`, the Claude CLI adapter parsed it and dropped it, and the Codex adapter accepted a non-zero exit when the output was longer than 200 characters.

## Decision

`runDomain` certifies a domain result only when three proofs agree. It checks them before it computes a grade and before the first database write.

1. **The engine does not report an interruption.** Each adapter returns one completion state with its answer: `complete`, `interrupted` or `unknown`. A stop reason that the provider documents as final gives `complete`. A stop reason that the provider documents as not final gives `interrupted`. Any other value, or no value, gives `unknown`. An answer with no text is `interrupted`, or the adapter throws as before (OpenRouter). An engine that reports its own interruption keeps that reason when the text is empty, so a refusal stays a refusal. When a CLI adapter finds no answer in the output, the raw output goes on as `unknown`. With no report in it, the domain fails. An `interrupted` answer fails the domain and its text is not parsed.
2. **The import reconciles with the report.** Every finding heading that the parser recognizes outside code becomes a row or is counted: as an exact duplicate, as a finding with no ID merged on title and file, or as a heading in a positive section. An ID in a heading position that did not become a finding fails the domain, unless the report declares no more findings than the import accounts for. The total that the model declares never creates rows and never fails a domain alone.
3. **The report proves its end when the engine cannot.** With the state `unknown`, the last level-2 heading outside code must be `## Coverage`, the last section of the output contract. A report with zero findings needs positive evidence in every state: a severity table with only zeros, or the final `## Coverage` heading.

An answer that fails a proof is a failed domain under the write contract of [ADR-45](ADR-45-one-rule-says-when-a-domain-result-is-valid.md): no grade, no certification, no LLM findings. A failed single-domain re-audit keeps the live result and its findings. It writes only the ledger row of the paid call.

The failure never starts a paid call. The runner excludes this error class from its retry by type, not by message text. The text of the rejected answer is not stored. The stored reason is one of five fixed sentences that the app wrote ([ADR-27](ADR-27-persisted-failure-text-is-public.md)). The paid call leaves one ledger row with `lostWork` ([ADR-36](ADR-36-every-paid-call-leaves-one-ledger-row.md)).

The completion state is an optional field on the adapter response, not an exception. The quality calls (reviewer, re-check, prompt generation) use the same adapters and ignore the field.

## Consequences

An empty answer, or one that the engine reports as interrupted, can no longer become grade A. One gap stays. With the state `unknown`, a text that was cut after the `## Coverage` heading passes, because the heading alone is the proof. A truncated answer on `claude_api`, which has a limit of 8 192 output tokens, now shows as a failed domain; before, the app graded the fragment.

An engine without a verified end signal depends on the final `## Coverage` heading. Codex CLI never reports `complete`: an empty answer is `interrupted`, and every other one is `unknown`. A Claude CLI answer with no JSON envelope is `unknown` too. A model on such an engine that omits the heading causes a false failure, and the user pays for a re-audit. The evidence for the heading comes from Claude CLI only: all 16 reports of one audit and all 50 results in a development database end with it.

A new engine must map its stop reasons to the three states before it runs audits. A stop reason that nobody mapped falls to `unknown`, which is the safe side.

The structured parse of the coverage section stays optional. Only the heading counts as proof.

## Detail

See `runDomain` in `src/lib/audit/runner.ts`, `AUDIT_OUTPUT_FORMAT` in `src/lib/audit/prompt-sanitizer.ts`, and [ADR-48](ADR-48-fenced-blocks-are-opaque-to-finding-detection.md) for what counts as "outside code".

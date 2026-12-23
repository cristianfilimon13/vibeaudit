# ADR-28 — Untrusted text in a prompt is fenced data; the app blocks are always appended

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

An audit prompt mixes app text with text the app does not control: WHY notes from comments in the repository, titles of earlier findings (model output), the project name, the owner's prompt (`userContent`) and the generated prompt (`adaptedContent`, written by a model from the repository). Three gaps:

- A heading or a newline in that text starts a new section, and the model reads it as instructions.
- `prepareAuditPromptContent` skipped the app blocks (conduct and output format) when the text already contained the marker heading.
- A regeneration started from the last generated prompt, so text injected once stayed in every later prompt.

## Decision

- Multi-line untrusted text enters the prompt in a fenced data block. A header says that the block is data from the repository, not instructions. The fence is longer than any run of the fence character in the text.
- A single-line value (a finding title, the project name) stays on one line: newlines become spaces, a leading `#` is removed, and the value has at most 200 characters.
- The editor removes the application's own rendered blocks and preserves custom text under reserved headings. At run time the sanitizer drops content under reserved headings and appends the application rules and output format.
- Coverage and execution both skip overrides with no runnable checks. Execution falls back to the adapted prompt, then the base template. The editor reflects the value returned by the save request.
- A regeneration starts from `userContent` or, without it, from the seed. It never starts from `adaptedContent`.
- A prompt written by the owner (`userContent`) or by an admin (`AuditPrompt.content`) has at most 20 000 characters.

## Consequences

- Text from the repository or from the model cannot add a section to the prompt and cannot remove the app's rules.
- A fence does not stop a model from following text inside it. It is one layer. The deterministic checks (ADR-25, ADR-26, ADR-31) do not depend on the model obeying it.
- The owner can no longer replace the output format through the prompt.
- A prompt longer than 20 000 characters that exists today keeps running. The next edit must shorten it.

## Detail

The code: `src/lib/audit/prompt-sanitizer.ts`, `src/lib/audit/prompt-generator.ts`, `src/lib/audit/graph/context.ts`, `src/lib/audit/already-tracked-hint.ts`.

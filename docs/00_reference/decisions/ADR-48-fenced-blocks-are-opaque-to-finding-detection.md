# ADR-48 — Fenced blocks are opaque to finding detection

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The parser had two models of a fenced code block, and they disagreed. `skipPreamble` kept a stack and treated a `markdown` or `md` fence as a wrapper at any position. `parseFindings` toggled a flag on each line that starts with three backticks at column 0. `unwrapMarkdownFence` took the first `markdown` fence as the opener and the last bare fence of the document as the closer, and kept only the text between them. A Markdown example in the middle of a report then removed every finding after it: 18 in one domain and 13 in another. Models also indent fences inside lists and put fences of the same length inside a wrapper.

## Decision

The parser has one block model. One linear pass marks each line as text, fence line or block interior. Every step reads the same marks: the preamble skip, the wrapper check, finding detection, the severity table and the coverage section.

- A fence line starts, after any indentation, with three or more backticks or tildes. An opening fence can also stand after a list marker (`- ` or `1. `). The info string of a backtick fence holds no backtick.
- A block closes on a fence line with the same character, at least the same length and no info string.
- An unclosed block runs to the end of the text.
- The interior of a block is opaque. No line in it opens a finding, anchors the start of the report or counts as a section heading. This includes a block marked `md` or `markdown` in the middle of a report.

The parser removes the Markdown wrapper only when it encloses the whole report. The opener is the first non-blank line of the report after the preamble, with the info string `markdown` or `md`. The closer is the last bare fence line of the text, with the same character and at least the same length. When a finding title or the `## Coverage` heading follows that line, the line closes an inner block and the wrapper has no closer. With no such pair, the parser removes nothing and the line opens a normal block.

A Markdown block that only shows an example is not the wrapper. The parser finds its end with a stack: a fence with an info string opens a block, and a bare fence closes the innermost block. The block is an example when report content follows its end:

- a finding title, a `## Grade:` or `## Score:` heading, or the `## Coverage` heading;
- under a heading of the text, also a `## Summary` heading or a severity row. With no heading above, these two can be a closing remark below a wrapped report.

When the next fence line is bare, the block can also be a wrapper with a plain block inside. Then only the content above that fence line counts.

The wrapper check does not use a CommonMark parser. CommonMark closes the wrapper at the first inner fence of the same length, which is the layout that models write.

A report that has one finding heading in the contract form (`### X-NN: Title`) accepts only that form. The compact and legacy forms open findings only in a report with no heading in the contract form. A line that starts with a field label never opens a finding.

A section such as `## Strengths` lists what works. The parser counts the finding titles in it and does not import them. One title is an exception: a `###` title with a severity other than INFO is a finding, and it ends the section.

## Consequences

Code samples and quoted reports cannot create findings or cut the report. The parser no longer reads a CSS class such as `min-h-0` in a remediation as a finding.

The model is strict on purpose. An unclosed fence hides everything after it. A wrapper that never closes hides the report down to the first bare fence line that can close it, or the whole report when there is none. The parser still returns the findings that it can see, and it lists the IDs of the hidden ones in `diagnostic.unimportedRefs`. `runDomain` reads that list before the first write and refuses the report, unless the report declares no more findings than the import accounts for ([ADR-47](ADR-47-domain-certified-only-with-proof-of-a-complete-answer.md)). Indentation does not count, so the model differs from CommonMark for a fence indented four spaces or more. A wrapped report that has a heading above the wrapper and a `## Summary` below it reads as an example, so its findings go to the same list. The parser does not import a real finding written in the compact form inside a contract-form report; it lists its ID too.

The pass is linear, so a long report or many unclosed fences cannot stall the worker.

The display rules of the refinement `format` phase count fences in their own way. They change only `markdownRefined` and are outside this decision.

## Detail

See `src/lib/audit/parser.ts`.

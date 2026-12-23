# ADR-07 — Markdown from the model never loads images

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

The report pages render markdown that the audit model wrote: the finding text and the auditor summary. The model reads the audited repository, so the content of a repository can shape that markdown. A markdown image makes the browser send a request when the page opens. The text chooses the URL, and the URL can be one of the instance itself, sent with the user's session. A report holds text, code and tables. It has no use for images.

## Decision

- Every place that renders markdown from the model uses one shared render configuration.
- An image never becomes an `<img>` element. The page shows its alt text as plain text.
- Raw HTML in the markdown stays inert text: the renderer runs without a raw-HTML plugin.
- Fragment links, including footnotes, stay in the same tab. Other links open in a new tab with `rel="noopener noreferrer"` when clicked.

## Consequences

- When a report opens, the browser sends no request that the report text chose.
- A model answer that points to a diagram or a screenshot shows only the alt text.
- The stored text does not change (the raw-immutability invariant). The rule applies at render time. An export keeps the text as written and has a header note about it.
- A new page that renders model text must use the shared configuration. A bare `<ReactMarkdown>` on model text is a defect.

## Detail

The two render sites today: `src/components/reports/markdown-report.tsx` and `src/components/redesign/findings/auditor-summary.tsx`.

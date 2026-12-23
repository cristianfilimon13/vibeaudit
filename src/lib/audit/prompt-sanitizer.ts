import remarkParse from "remark-parse";
import { unified } from "unified";
import { AuditDomain } from "@/generated/prisma";
import { allowedCategoriesFor } from "./taxonomy";

const PROMPT_HEADING_PATTERN = /^##\s+Prompt\s*$/im;

const TERMINAL_SECTION_PATTERNS = [
  /^##\s+When\s+to\s+Run\b/im,
  /^##\s+Post-Audit\b/im,
  /^##\s+Post\s+Audit\b/im,
  /^##\s+Example\s+Output\b/im,
];

// A whole Markdown heading, including optional closing hashes. Only horizontal
// spaces separate words, so the next line cannot complete a heading.
const APP_BLOCK_HEADING =
  /^ {0,3}##[ \t]+(?:Audit[ \t]+Conduct[ \t]+Rules|Output[ \t]+Format[ \t]+\(MANDATORY\))(?:[ \t]+#+)?[ \t]*$/i;

export const AUDIT_OUTPUT_FORMAT = `
## Output Format (MANDATORY)

Your audit report MUST follow this exact structure:

### 1. YAML Frontmatter
\`\`\`
---
domain: <domain name>
---
\`\`\`

### 2. Summary
Add a \`## Summary\` section immediately after the frontmatter. Write 1-3 sentences that summarize the domain's current state, the most important risk pattern, and the cleanup direction.

### 3. Executive Summary
| Severity | Count |
|----------|-------|
| CRITICAL | N |
| HIGH | N |
| MEDIUM | N |
| LOW | N |
| INFO | N |

### 4. Findings
Each finding MUST use this heading format:
\`### C-01: Title\` (C=Critical, H=High, M=Medium, L=Low, I=Info)

Each finding MUST include these fields:
- **File:** \`path/to/file.ext\` (line N)
- **Category:** exactly one of the allowed sub-domain tags for this domain (see "Sub-domain tagging" in the Audit Conduct Rules above)
- **Risk:** Description of the risk
- **Details:** What was found and why it matters
- **Remediation:** How to fix it

When the same root cause appears in many places, create one finding and include:
- **Scope:** How many files/routes/components are affected
- **Evidence:** A concise list of representative files or patterns

Do NOT create separate findings for every occurrence of the same root cause.

### 5. Coverage (MANDATORY)
Add a \`## Coverage\` section after the findings, listing every numbered audit section of this prompt with exactly one of these three states:
- \`covered — findings: C-01, M-03\` — the section produced findings; list their refs
- \`covered — clean\` — the section was checked and found clean
- \`not covered — <reason>\` — the section was not checked; state why

Never omit this section, and never mark a section \`covered — clean\` unless its checks were actually performed.

### 6. Output Requirements
Write only the audit report. Do not ask for permission, do not write files, and do not include process notes or tool-use commentary.

Audit results MUST be written entirely in English, regardless of the language used in the codebase, comments, documentation, project context, or custom prompt text.

Report only the current audit findings. Do NOT compare against previous audit runs; historical comparison is handled by the application UI.
`;

// Slot filled per-domain by `renderAuditConductInstructions` with
// `allowedCategoriesFor(domain)` — the domain itself.
const ALLOWED_SUBDOMAIN_TAGS_TOKEN = "{{ALLOWED_SUBDOMAIN_TAGS}}";

// Shared conduct rules for every domain. Injected by
// `prepareAuditPromptContent` ahead of `AUDIT_OUTPUT_FORMAT` into every audit
// prompt that leaves this codebase — meta-template, freshly generated, or
// stale `adaptedContent` predating this constant.
export const AUDIT_CONDUCT_INSTRUCTIONS = `
## Audit Conduct Rules

### Evidence bar (hard requirement)
- Every finding MUST cite a real file path and line number that exists in the repository,
  plus a short quoted snippet (max 10 lines) of the offending code.
- Never report a finding whose evidence you have not read during this audit run.
- Absence claims ("there is no rate limiting", "X is never validated") are allowed ONLY
  when the finding shows the search that was performed (the command run, or the explicit
  list of files checked) and that search came back empty.
- Do not report claims about infrastructure that is not visible in the repository
  (backups, runtime topology, hosting, external dashboards) unless a config file in the
  repo proves the claim.

### Finding budget & filler ban
- Report at most 25 findings. When more candidates exist, keep the highest-severity,
  highest-confidence ones and list the remainder as one-line bullets in the Coverage
  section.
- A clean area is a valid result. When a section checks out, record it as clean in the
  Coverage section. Do NOT invent low-value findings to fill space.
- INFO findings are reserved for concrete, project-specific, actionable observations.
  Never emit generic best-practice advice as a finding.

### Severity philosophy (consequence-based)
Severity is judged by consequence and likelihood — never by how many places the issue
appears in or how easy it is to fix.
- **CRITICAL** — exploitable now, actively causing data loss/corruption/outage, or leaking
  secrets/PII on production paths. Test: if an on-call engineer would not be paged for it,
  it is not CRITICAL.
- **HIGH** — a real incident or exploit is one ordinary step away (one precondition, one
  config slip, one attacker action), or a core flow is unprotected.
- **MEDIUM** — latent risk or degraded quality that will bite under growth, load, or team
  change.
- **LOW** — hygiene; worth fixing opportunistically.
- When torn between two severities, choose the lower one and say why in **Details:**.

### Sub-domain tagging
Every finding MUST include a **Category:** field with exactly one of these allowed
sub-domain tags: ${ALLOWED_SUBDOMAIN_TAGS_TOKEN}.

### Coverage section (MANDATORY, end of report)
After the findings, add a \`## Coverage\` section listing every numbered audit section of
this prompt with exactly one of:
- \`covered — findings: C-01, M-03\`
- \`covered — clean\`
- \`not covered — <reason>\`

This section is how reviewers distinguish "clean" from "not looked at". Never omit it,
and never mark a section \`covered — clean\` unless its checks were actually performed.

### Coverage manifest (when provided)
When the run supplies a Coverage Manifest (a list of files/routes/components), treat it as
the mandatory audit surface: every manifest entry must appear in the Coverage section as
covered or explicitly not covered with a reason. Prefer manifest entries over
self-selected exploration when time is limited.
`;

function unwrapOuterCodeFence(content: string): string {
  const trimmed = content.trim();
  const match = trimmed.match(/^```(?:markdown|md|text)?[ \t]*\n([\s\S]*?)\n```$/i);
  // Two separate examples do not form a wrapper around the checks between them.
  return match && !/^ {0,3}`{3,}[ \t]*$/m.test(match[1]) ? match[1].trim() : trimmed;
}

function extractPromptBody(content: string): string {
  const promptHeading = content.match(PROMPT_HEADING_PATTERN);
  if (promptHeading?.index === undefined) return content;

  const headingEnd = promptHeading.index + promptHeading[0].length;
  const nextLine = content.indexOf("\n", headingEnd);
  return content.slice(nextLine === -1 ? headingEnd : nextLine + 1);
}

/** The text before the first heading that one of the patterns matches. */
function cutAtFirstHeading(content: string, patterns: RegExp[]): string {
  let endIndex = content.length;
  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (match?.index !== undefined && match.index < endIndex) {
      endIndex = match.index;
    }
  }
  return content.slice(0, endIndex);
}

function removeComparisonSections(content: string): string {
  return content
    .replace(/\n#{2,4}\s+(?:Previous\s+Audit\s+Comparison|Comparison\s+With\s+Previous\s+Audit)[\s\S]*?(?=\n#{2,4}\s+|$)/gi, "\n")
    .replace(/\n\|\s*RESOLVED\s*\|\s*STILL\s*OPEN\s*\|\s*NEW\s*\|\s*REGRESSION\s*\|[\s\S]*?(?=\n\n|\n#{2,4}\s+|$)/gi, "\n")
    .replace(/\n\s*-\s+Previous\s+Audit\s+Comparison\s+table[^\n]*/gi, "");
}

function appendAuditOutputFormat(content: string): string {
  return `${content.trim()}\n${AUDIT_OUTPUT_FORMAT}`.trim();
}

function renderAuditConductInstructions(domain: AuditDomain): string {
  const allowedTags = allowedCategoriesFor(domain).join(", ");
  return AUDIT_CONDUCT_INSTRUCTIONS.replace(ALLOWED_SUBDOMAIN_TAGS_TOKEN, allowedTags);
}

function appendAuditConductInstructions(content: string, domain: AuditDomain): string {
  return `${content.trim()}\n${renderAuditConductInstructions(domain)}`.trim();
}

export function sanitizeAuditPromptContent(content: string | null | undefined): string {
  if (!content) return "";

  let sanitized = content.replace(/\r\n/g, "\n");
  sanitized = extractPromptBody(sanitized);
  sanitized = cutAtFirstHeading(sanitized, TERMINAL_SECTION_PATTERNS);
  sanitized = unwrapOuterCodeFence(sanitized);
  sanitized = removeComparisonSections(sanitized);

  return sanitized.trim();
}

// CommonMark HTML blocks of types 1–5 can consume the following headings
// even after a blank line. Close only the unfinished block at the end.
function missingHtmlEnd(value: string): string | undefined {
  const html = value.trimStart();
  const tag = /^<(script|pre|style|textarea)(?=\s|>|$)/i.exec(html)?.[1];
  if (tag) {
    if (!/<\/(?:script|pre|style|textarea)>/i.test(html)) return `</${tag}>`;
  } else if (html.startsWith("<!--")) {
    if (!html.includes("-->", 4)) return "-->";
  } else if (html.startsWith("<?")) {
    if (!html.includes("?>")) return "?>";
  } else if (html.startsWith("<![CDATA[")) {
    if (!html.includes("]]>")) return "]]>";
  } else if (/^<![a-z]/i.test(html) && !html.includes(">")) {
    return ">";
  }
}

// Only a real Markdown heading can reserve a section. A list may contain
// both headings and examples. Only a root code block can leave a fence open
// across the blank line before the mandatory sections.
function promptStructure(content: string) {
  const headings = new Set<number>();
  const root = unified().use(remarkParse).parse(content);
  const pending = [...root.children];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "heading" && node.depth === 2 && node.position) {
      const { start, end } = node.position;
      if (APP_BLOCK_HEADING.test(content.slice(start.offset, end.offset))) headings.add(start.line - 1);
    } else if (node.type === "list" || node.type === "listItem" || node.type === "blockquote") {
      pending.push(...node.children);
    }
  }
  const last = root.children.at(-1);
  let fence: string | undefined;
  if (last?.type === "code" && last.position) {
    const { start, end } = last.position;
    const code = content.slice(start.offset, end.offset);
    const opening = /^(`{3,}|~{3,})/.exec(code)?.[1];
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(code.slice(code.lastIndexOf("\n") + 1));
    if (opening && (start.line === end.line || !closing?.[1].startsWith(opening))) fence = opening;
  }
  const htmlEnd = last?.type === "html" ? missingHtmlEnd(last.value) : undefined;
  return { headings, fence, htmlEnd };
}

// A later check can contain its own example. Only a closing delimiter
// before the next opener can finish the original example around a saved pair.
function repairLegacyExample(content: string, suffix: string): string {
  const pair = content.indexOf(suffix + "\n");
  if (pair === -1) return content;
  const before = content.slice(0, pair);
  const after = content.slice(pair + suffix.length);
  const { fence, htmlEnd } = promptStructure(before);
  if (fence) {
    for (const marker of after.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
      if (!marker[1].startsWith(fence)) continue;
      if (/^[ \t]*$/.test(marker[2])) return content;
      break;
    }
    return before + "\n" + fence + after;
  }
  if (htmlEnd && !after.toLowerCase().includes(htmlEnd.toLowerCase())) {
    return before + "\n" + htmlEnd + after;
  }
  return content;
}

// Older saves included the rendered app blocks. Remove just those exact blocks
// so checks added below them survive. A different block under a reserved heading
// remains editable, but must never replace the app's rules at audit time.
function withoutAppBlocks(content: string, domain: AuditDomain, mode: "edit" | "run"): string {
  if (!content) return "";
  const blocks = [renderAuditConductInstructions(domain).trim(), AUDIT_OUTPUT_FORMAT.trim()];
  // Old saves appended this suffix even after an unclosed fence. Peel it
  // before scanning the Markdown so the fence cannot hide it.
  const suffix = "\n\n" + blocks.join("\n\n");
  const original = content;
  content = content.replace(/\r\n?/g, "\n");
  const hadSuffix = content.endsWith(suffix);
  if (hadSuffix) content = content.slice(0, -suffix.length);
  const repaired = repairLegacyExample(content, suffix);
  const lines = repaired.split("\n");
  const { headings, fence, htmlEnd } = promptStructure(repaired);
  const blockLines = blocks.map((block) => block.split("\n"));
  const body: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (headings.has(i)) {
      const block = blockLines.find((candidate) =>
        candidate.every((expected, offset) => lines[i + offset] === expected)
      );
      if (block) {
        if (body.at(-1) === "") body.pop(); // separator added before the block
        i += block.length - 1;
        continue;
      }
      if (mode === "run") return body.join("\n").trim();
    }
    body.push(line);
  }

  if (mode === "edit" && body.length === lines.length) {
    return hadSuffix || repaired !== content ? repaired : original;
  }
  // Keep the app rules outside an unfinished example, even on repeated preparation.
  if (mode === "run" && fence) body.push(fence);
  if (mode === "run" && htmlEnd) body.push(htmlEnd);
  return body.join("\n").trim();
}

export function editableAuditPromptContent(
  content: string | null | undefined,
  domain: AuditDomain
): string | null {
  if (content == null) return null;
  const body = withoutAppBlocks(content, domain, "edit");
  // Keep custom text editable even when it is under a reserved heading.
  const trimmed = body.trim();
  return !trimmed || /^##[ \t]+Prompt$/i.test(trimmed) ? null : body;
}

export function auditPromptBody(content: string | null | undefined, domain: AuditDomain): string {
  return withoutAppBlocks(sanitizeAuditPromptContent(content), domain, "run");
}

/** Select the original text so preparation sanitizes the chosen prompt only once. */
export function configuredAuditPrompt(
  config: { userContent: string | null; adaptedContent: string | null },
  domain: AuditDomain
): string | null {
  for (const text of [config.userContent, config.adaptedContent]) {
    if (text && auditPromptBody(text, domain)) return text;
  }
  return null;
}

// `domain` is mandatory so every prompt that leaves this codebase —
// meta-template, freshly generated, or stale `adaptedContent` from before
// this constant existed — carries the conduct rules (with the domain's
// allowed `**Category:**` sub-tags injected) and the Category/Coverage
// requirements in `AUDIT_OUTPUT_FORMAT`. `allowedCategoriesFor(domain)` is
// `[domain]`, so each finding's Category is the audited domain.
export function prepareAuditPromptContent(
  content: string | null | undefined,
  domain: AuditDomain
): string {
  const body = auditPromptBody(content, domain);
  return appendAuditOutputFormat(appendAuditConductInstructions(body, domain));
}

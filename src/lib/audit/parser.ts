import { FindingSeverity, type AuditDomain } from "@/generated/prisma";
import { log } from "@/lib/logger";
import { sanitizeText } from "@/lib/log-scrub";
import { redactAndCapFindingBody, redactSecrets } from "@/lib/audit/secret-redaction";
import { TEXT_FIELD_MAX_CHARS } from "@/lib/audit/text-limits";
import { severityOrder } from "@/lib/findings/grade";
import { coverageSchema, type Coverage } from "@/lib/schemas/coverage";

export interface ParsedFinding {
  severity: FindingSeverity;
  category: string;
  title: string;
  description: string;
  filePath: string | null;
  lineNumber: number | null;
  codeSnippet: string | null;
  suggestion: string | null;
  findingRef: string | null;
  /** Set when the parser had to check for secrets before a possible cut. */
  redactionApplied?: boolean;
}

export interface SeverityCounts {
  CRITICAL: number;
  HIGH: number;
  MEDIUM: number;
  LOW: number;
  INFO: number;
}

export interface ComparisonCounts {
  RESOLVED: number;
  STILL_OPEN: number;
  NEW: number;
  REGRESSION: number;
}

// What the parser did with every finding title it saw. It only reports: the
// parser never rejects a report. Numbers and IDs, no report text.
// Accounted for: imported + exactDuplicates + legacyCollapsed + skippedPositive.
export interface ImportDiagnostic {
  /** Finding titles recognized outside code blocks. */
  openers: number;
  imported: number;
  /** Same ID, same title, same file. */
  exactDuplicates: number;
  /** Findings with no ID, merged on title and file. */
  legacyCollapsed: number;
  /** Titles in positive sections, skipped on purpose. */
  skippedPositive: number;
  /** IDs in the place of a title that did not become a finding, one per title. */
  unimportedRefs: string[];
  /** Sum of the severity table, or null when there is no table. */
  declaredTotal: number | null;
  /** The severity table exists and holds only zeros. */
  zeroDeclared: boolean;
  /** The last level 2 heading outside code blocks is `## Coverage`. */
  endsWithCoverage: boolean;
}

export interface ParsedResult {
  grade: string | null;
  score: number | null;
  summary: string | null;
  findings: ParsedFinding[];
  severityCounts: SeverityCounts | null;
  comparisonCounts: ComparisonCounts | null;
  // Parsed `## Coverage` section, or null when absent/unparsable —
  // see `parseCoverageSection`. Run persistence continues either way.
  coverage: Coverage | null;
  diagnostic: ImportDiagnostic;
}

// The most characters of a report line that go into a log entry.
const LOGGED_LINE_MAX_CHARS = 500;

// A storage mask or a cut can hide an email or part of a Bearer token from
// the logger. Find all log masks on the complete line before taking a preview.
function logPreview(text: string): string {
  return sanitizeText(text).slice(0, LOGGED_LINE_MAX_CHARS);
}

// The one model of a fenced code block (ADR-48). The preamble, the wrapper, the
// findings, the severity table and the coverage section all read these marks, so
// they cannot disagree on what is code.
type BlockLineKind = "text" | "delimiter" | "code";

interface FenceLine {
  char: string;
  length: number;
  info: string;
  // The fence stands after a list marker (`- ```ts`), so it can only open a block.
  opensListItem: boolean;
}

const FENCE_PATTERN = /^\s*((?:(?:[-*+]|\d{1,9}[.)])\s+)*)(`{3,}|~{3,})/;

function parseFenceLine(line: string): FenceLine | null {
  const match = FENCE_PATTERN.exec(line);
  if (!match) return null;
  const char = match[2][0];
  const info = line.slice(match[0].length).trim();
  // "```npm test``` runs the suite" is inline code, not a fence.
  if (char === "`" && info.includes("`")) return null;
  return { char, length: match[2].length, info, opensListItem: match[1] !== "" };
}

function isBareFence(line: FenceLine | null): line is FenceLine {
  return line !== null && line.info === "" && !line.opensListItem;
}

function closesFence(open: FenceLine, line: FenceLine | null): boolean {
  return (
    isBareFence(line) &&
    line.char === open.char &&
    line.length >= open.length
  );
}

// Indentation does not count: models indent the fences of a list item. A block
// with no closing line runs to the end of the text.
function markBlockLines(lines: string[]): BlockLineKind[] {
  let open: FenceLine | null = null;
  return lines.map((line) => {
    const fence = parseFenceLine(line);
    if (open) {
      if (!closesFence(open, fence)) return "code";
      open = null;
      return "delimiter";
    }
    if (!fence) return "text";
    open = fence;
    return "delimiter";
  });
}

// Legacy format patterns
const LEGACY_GRADE_PATTERN = /##\s*Grade:\s*([A-F])/i;
const SCORE_PATTERN = /##\s*Score:\s*(\d+)/i;
const LEGACY_FINDING_HEADER_PATTERN =
  /^ {0,3}###\s*\[?(CRITICAL|HIGH|MEDIUM|LOW|INFO)\]?\s*[—–-]\s*(.+)/i;

// New format patterns
// Match YAML frontmatter anywhere (not just start), handles double --- and preamble
const YAML_FRONTMATTER_PATTERN = /---\s*\ngrade:\s*([^\n]+)\n/;
// Format DETECTION must not require `grade:` specifically. The mandated AUDIT_OUTPUT_FORMAT
// frontmatter emits only `domain:` — no grade field at all — so a fully
// conformant report was falling through to the legacy path, which disables
// the `**Risk:**` -> description fallback below and silently drops every
// finding whose only description source is `**Risk:**`. Accept either key as
// the frontmatter marker; grade EXTRACTION (`parseYamlGrade`) still requires
// the literal `grade:` key and is unchanged.
const YAML_FRONTMATTER_MARKER_PATTERN = /---\s*\n(?:grade|domain):\s*[^\n]+\n/;
// The contract form, `### H-01: Title`, after at most three spaces: an ID inside a
// line (`min-h-0`, "see H-02") is no title.
// Accept ### or #### headers; separator after the ID can be `:`, em-dash, en-dash, hyphen, or middle-dot.
// Optional `(TAG)` between ID and separator handles forms like `### H-02 (REGRESSION): ...`.
const NEW_FINDING_ID_PATTERN =
  /^ {0,3}#{3,4}\s*(C|H|M|L|I)-(\d+)\s*(?:\([^)]+\)\s*)?[:·—–-]\s*(.*)/i;
// Compact format: **H-01:** desc, **H-01: desc**, **H-01** — desc, or with a
// status before the ID: **🆕 NEW — M-01:** desc. The bold text starts with the
// whole ID. The statuses are a closed list, so `**Related — H-02:**` and
// `**Remediation:** … H-02` stay in the body of the finding they stand in.
const COMPACT_FINDING_PATTERN =
  /^\s*\*\*(?:(?:\p{Extended_Pictographic}\uFE0F?\s*)?(?:NEW|STILL\s+OPEN|REGRESSION|RESOLVED)\s*[·—–-]\s*)?(C|H|M|L|I)-(\d+)(?!-?\w)(.*)/iu;
const SEVERITY_PREFIX_MAP: Record<string, string> = {
  C: "CRITICAL",
  H: "HIGH",
  M: "MEDIUM",
  L: "LOW",
  I: "INFO",
};

// Shared field patterns — handle both **Field**: and **Field:** forms
const CATEGORY_PATTERN = /\*\*Category:?\*\*:?\s*(.+)/i;
const FILE_LABEL_PATTERN = /\*\*File:?\*\*:?\s*/i;
const FILE_PATTERN = /\*\*File:?\*\*:?\s*`?([^`\n(,;]+)(?::(\d+)(?:[-–—]\d+)?)?`?\s*(?:[,;]|\(line\s*(\d+)\))?/i;
// Description/Details label. Captures inline content when present; an empty
// capture signals a multi-line block whose body follows on subsequent lines.
// The bullet and the spaces after it are one optional group: two `\s*` next to
// each other try every split of a long run of spaces, which is quadratic.
const DESC_BLOCK_LABEL_PATTERN =
  /^\s*(?:[-*]\s*)?\*\*(?:Description|Details):?\*\*:?\s*(.*)$/i;
const SUGGESTION_LABEL_PATTERN =
  /^\s*(?:[-*]\s*)?\*\*(?:Suggestion|Remediation):?\*\*:?\s*(.*)$/i;
const RISK_PATTERN = /\*\*Risk:?\*\*:?\s*(.+)/i;
// Any known field label at line start — terminates an open description block.
const FIELD_LABEL_PATTERN =
  /^\s*(?:[-*]\s*)?\*\*(?:Category|File|Location|Description|Details|Suggestion|Remediation|Risk|Impact|Severity|Evidence|Affected|References?):?\*\*/i;
// A `**Risk:**` whose value is only a severity keyword is metadata (the new CLI
// format puts the body under `**Details:**`), so it must not become the prose.
const SEVERITY_WORD_PATTERN = /^(CRITICAL|HIGH|MEDIUM|LOW|INFO)$/i;

// New format table patterns
const SEVERITY_ROW_PATTERN =
  /\|\s*(CRITICAL|HIGH|MEDIUM|LOW|INFO)\s*\|\s*(\d+)\s*\|/i;
const COMPARISON_ROW_PATTERN =
  /\|\s*RESOLVED\s*\|\s*(\d+)\s*\|\s*STILL\s*OPEN\s*\|\s*(\d+)\s*\|\s*NEW\s*\|\s*(\d+)\s*\|\s*REGRESSION\s*\|\s*(\d+)\s*\|/i;
const SUMMARY_HEADING_PATTERN = /^##\s+Summary\s*$/i;
const HEADING_PATTERN = /^#{1,6}\s+\S/;

function hasYamlFrontmatter(markdown: string): boolean {
  return YAML_FRONTMATTER_MARKER_PATTERN.test(markdown);
}

// Flexible grade patterns for various CLI output formats. The spaces before the
// grade have their own `\s*` only after a star, so one run of spaces has one
// split and the match stays linear.
const FLEXIBLE_GRADE_PATTERN = /(?:\*\*)?Grade?(?:\*\*)?[\s:]+(?:\*\*?\s*)?(A\+\+|A\+|A-|A|B\+|B-|B|C\+|C-|C|D\+|D-|D|E|F)(?:\s|[*|,]|$)/i;
const SCORE_INLINE_PATTERN = /Score:?\s*(\d+(?:\.\d+)?)\s*\/\s*10/i;

function cleanGrade(raw: string): string | null {
  const cleaned = raw.replace(/\*/g, "").trim().toUpperCase();
  return cleaned || null;
}

function parseYamlGrade(markdown: string): string | null {
  // Try YAML frontmatter first
  const yamlMatch = markdown.match(YAML_FRONTMATTER_PATTERN);
  if (yamlMatch) return cleanGrade(yamlMatch[1]);

  // Try flexible inline grade (e.g. "**Grad: B+**", "Grade: A-")
  const flexMatch = markdown.match(FLEXIBLE_GRADE_PATTERN);
  if (flexMatch) return cleanGrade(flexMatch[1]);

  return null;
}

function parseInlineScore(markdown: string): number | null {
  const match = markdown.match(SCORE_INLINE_PATTERN);
  if (!match) return null;
  return Math.min(100, Math.round(parseFloat(match[1]) * 10));
}

function parseSeverityCounts(
  lines: string[],
  kinds: BlockLineKind[]
): SeverityCounts | null {
  const counts: SeverityCounts = {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
    INFO: 0,
  };
  let found = false;

  for (let i = 0; i < lines.length; i++) {
    if (kinds[i] !== "text") continue;
    const match = lines[i].match(SEVERITY_ROW_PATTERN);
    if (match) {
      const severity = match[1].toUpperCase() as keyof SeverityCounts;
      if (severity in counts) {
        // A second table must not hide what the first one declares.
        counts[severity] = Math.max(counts[severity], parseInt(match[2], 10));
        found = true;
      }
    }
  }

  return found ? counts : null;
}

function parseComparisonCounts(markdown: string): ComparisonCounts | null {
  for (const line of markdown.split("\n")) {
    const match = line.match(COMPARISON_ROW_PATTERN);
    if (match) {
      return {
        RESOLVED: parseInt(match[1], 10),
        STILL_OPEN: parseInt(match[2], 10),
        NEW: parseInt(match[3], 10),
        REGRESSION: parseInt(match[4], 10),
      };
    }
  }
  return null;
}

// `## Coverage` states, as mandated by `AUDIT_OUTPUT_FORMAT` /
// `AUDIT_CONDUCT_INSTRUCTIONS` (src/lib/audit/prompt-sanitizer.ts):
//   `<title>: covered — findings: C-01, M-03`
//   `<title>: covered — clean`
//   `<title>: not covered — <reason>`
// A line is split on its first `:` and each pattern reads the trimmed text after
// it, from its first character. The title is not part of a pattern: `(.+?)`
// before a class that also matches its characters is quadratic. A line whose
// state does not come right after its first `:` is skipped: no `:` at all, a `:`
// inside the title, `**<title>:** covered`.
const LEVEL_2_HEADING_PATTERN = /^##\s+\S/;
const COVERAGE_HEADING_PATTERN = /^##\s+Coverage\b/i;
// The whole heading: `## Coverage gaps` is another section, and no sign that the
// report is complete.
const COVERAGE_END_PATTERN = /^##\s+Coverage:?$/i;
const NOT_COVERED_STATE_PATTERN = /^not\s+covered\s*[—–-]+/i;
const COVERED_FINDINGS_STATE_PATTERN = /^covered\s*[—–-]+\s*findings:?/i;
const COVERED_CLEAN_STATE_PATTERN = /^covered\s*[—–-]+\s*clean$/i;
// A finding ref is a severity letter + index, the same ids the finding headers
// carry (`### H-01: …`). Anchored on word boundaries so it picks ids out of the
// prose models tend to append after them.
const FINDING_REF_PATTERN = /\b([CHML]-\d{1,3})\b/gi;
// A longer line is not a coverage entry: it is skipped.
const COVERAGE_LINE_MAX_CHARS = 2_000;

function cleanCoverageTitle(raw: string): string {
  return raw
    .replace(/^\s*[-*]\s+/, "")
    .replace(/^\d+[.)]\s*/, "")
    // The lookbehind lets a match start only where a run of dashes starts.
    .replace(/(?<![-–—])[-–—]+\s*$/, "")
    .trim();
}

// Parses the `## Coverage` section into a `Coverage` object validated against
// `coverageSchema` (src/lib/schemas/coverage.ts). Persist-only —
// no UI reads it. A missing section, an unparsable body,
// or a schema-validation failure all return `null` with a warn log; the run
// continues either way (coverage is never a hard-fail condition).
export function parseCoverageSection(markdown: string): Coverage | null {
  const lines = markdown.split(/\r?\n/);
  const kinds = markBlockLines(lines);
  const startIdx = lines.findIndex(
    (line, i) => kinds[i] === "text" && COVERAGE_HEADING_PATTERN.test(line.trim())
  );
  if (startIdx === -1) {
    log.warn("[Parser] No ## Coverage section found in audit markdown");
    return null;
  }

  const sections: Coverage["sections"] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (kinds[i] !== "text") continue;
    const line = lines[i].trim();
    if (HEADING_PATTERN.test(line)) break;
    if (!line || lines[i].length > COVERAGE_LINE_MAX_CHARS) continue;

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const title = cleanCoverageTitle(line.slice(0, colonIdx));
    const state = line.slice(colonIdx + 1).trim();

    const notCoveredMatch = state.match(NOT_COVERED_STATE_PATTERN);
    if (notCoveredMatch) {
      const reason = state.slice(notCoveredMatch[0].length).trim();
      if (reason) sections.push({ title, status: "not_covered", reason });
      continue;
    }

    const findingsMatch = state.match(COVERED_FINDINGS_STATE_PATTERN);
    if (findingsMatch) {
      // Extract ids by shape, never by splitting the tail on commas: real
      // answers append prose justification after the refs, and comma-splitting
      // turned each clause into a "ref" (seen in a live run, 2026-08-09).
      const findingRefs = Array.from(
        state.slice(findingsMatch[0].length).matchAll(FINDING_REF_PATTERN),
        (match) => match[1].toUpperCase()
      );
      if (findingRefs.length === 0) {
        // No id means nothing downstream can join this section to a finding,
        // so it is not usable coverage evidence — drop it rather than record
        // an empty list that reads as "covered".
        log.warn("[Parser] Coverage line claims findings but names none", {
          line: logPreview(line),
        });
        continue;
      }
      sections.push({
        title,
        status: "covered_findings",
        findingRefs: Array.from(new Set(findingRefs)),
      });
      continue;
    }

    if (COVERED_CLEAN_STATE_PATTERN.test(state)) {
      sections.push({ title, status: "covered_clean" });
    }
  }

  if (sections.length === 0) {
    log.warn("[Parser] ## Coverage section found but no entries could be parsed", {
      linesScanned: lines.length - startIdx - 1,
    });
    return null;
  }

  const validated = coverageSchema.safeParse({ sections });
  if (!validated.success) {
    log.warn("[Parser] ## Coverage section failed schema validation", {
      error: validated.error.message,
    });
    return null;
  }

  return validated.data;
}

function endsWithCoverage(lines: string[], kinds: BlockLineKind[]): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (kinds[i] === "text" && LEVEL_2_HEADING_PATTERN.test(line)) {
      return COVERAGE_END_PATTERN.test(line);
    }
  }
  return false;
}

function parseSummary(markdown: string): string | null {
  const lines = markdown.split("\n");
  const startIndex = lines.findIndex((line) => SUMMARY_HEADING_PATTERN.test(line.trim()));
  if (startIndex === -1) {
    return null;
  }

  const summaryLines: string[] = [];
  for (let i = startIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (HEADING_PATTERN.test(line.trim())) {
      break;
    }
    summaryLines.push(line);
  }

  const summary = summaryLines.join("\n").trim();
  return summary.length > 0 ? summary : null;
}

// What can start a report, strongest first. `OTHER` is a heading or a compact
// finding: a legacy report has nothing stronger. It marks a report inside a
// Markdown block, but in the text it is no reason to cut what stands above it.
const REPORT_START = { FRONTMATTER: 0, TITLE: 1, FINDING: 2, OTHER: 3, NONE: 4 } as const;
type ReportStartRank = (typeof REPORT_START)[keyof typeof REPORT_START];

interface ReportStart {
  rank: ReportStartRank;
  index: number;
}

const FRONTMATTER_KEY_PATTERN = /^(audit_id|grade|domain|audit_date|severity_counts):/;
const FINDING_HEADING_PATTERN = /^ {0,3}#{3,4}\s*(C|H|M|L|I)-\d+\b/i;
const REPORT_SECTION_PATTERN = /^##\s*(?:Grade:|Score:|Summary$)/i;
const SECTION_HEADING_PATTERN = /^#{1,2}\s+\S/;

// A key below the next fence is in another block, so it is no frontmatter key.
function startsFrontmatter(lines: string[], kinds: BlockLineKind[], index: number): boolean {
  if (!/^---\s*$/.test(lines[index])) return false;
  for (let i = index + 1; i < index + 8 && kinds[i] === kinds[index]; i++) {
    if (FRONTMATTER_KEY_PATTERN.test(lines[i])) return true;
  }
  return false;
}

function reportStartRank(lines: string[], kinds: BlockLineKind[], index: number): ReportStartRank {
  const line = lines[index];
  if (startsFrontmatter(lines, kinds, index)) return REPORT_START.FRONTMATTER;
  if (/^#\s+\S/.test(line)) return REPORT_START.TITLE;
  if (FINDING_HEADING_PATTERN.test(line)) return REPORT_START.FINDING;
  if (HEADING_PATTERN.test(line) || COMPACT_FINDING_PATTERN.test(line)) {
    return REPORT_START.OTHER;
  }
  return REPORT_START.NONE;
}

function isFindingTitle(line: string): boolean {
  return (
    FINDING_HEADING_PATTERN.test(line) ||
    LEGACY_FINDING_HEADER_PATTERN.test(line) ||
    COMPACT_FINDING_PATTERN.test(line)
  );
}

// A line that only a report has. Prose above a wrapper has none of them.
function isReportContent(line: string): boolean {
  const trimmed = line.trim();
  return (
    isFindingTitle(line) ||
    SEVERITY_ROW_PATTERN.test(line) ||
    REPORT_SECTION_PATTERN.test(trimmed) ||
    COVERAGE_END_PATTERN.test(trimmed)
  );
}

function parseMarkdownFence(line: string): FenceLine | null {
  const fence = parseFenceLine(line);
  return fence && !fence.opensListItem && /^(?:markdown|md)$/i.test(fence.info) ? fence : null;
}

// How much a line proves that the report goes on: 2 for a part that only the report
// has, 1 for a summary or a severity table, which a closing remark can repeat.
function reportProof(line: string): 0 | 1 | 2 {
  if (!isReportContent(line)) return 0;
  return SEVERITY_ROW_PATTERN.test(line) || SUMMARY_HEADING_PATTERN.test(line.trim()) ? 1 : 2;
}

// The opening lines of the Markdown blocks that only show an example. Such a block
// closes after the blocks inside it, and the report goes on below. Under a heading,
// a summary or a severity table below is enough: the report started above.
//
// The first bare fence below can belong to a wrapper that has a block with no info
// string inside. Then only report content above that fence proves the example.
function findExampleBlocks(lines: string[], kinds: BlockLineKind[]): Set<number> {
  const fences = lines.map(parseFenceLine);

  const proofBelow: number[] = [];
  let anywhere = 0;
  let certain = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    proofBelow[i] = certain;
    const fence = fences[i];
    if (fence) {
      certain = isBareFence(fence) ? 0 : anywhere;
    } else {
      const proof = reportProof(lines[i]);
      anywhere = Math.max(anywhere, proof);
      certain = Math.max(certain, proof);
    }
  }

  const examples = new Set<number>();
  const open: { index: number; fence: FenceLine; proofNeeded: number }[] = [];
  let headingAbove = false;
  for (let i = 0; i < lines.length; i++) {
    const fence = fences[i];
    const top = open.at(-1);
    if (!fence) {
      headingAbove ||= kinds[i] === "text" && HEADING_PATTERN.test(lines[i].trim());
    } else if (top && closesFence(top.fence, fence)) {
      open.pop();
      if (proofBelow[i] >= top.proofNeeded) examples.add(top.index);
    } else if (!top || !isBareFence(fence)) {
      open.push({ index: i, fence, proofNeeded: headingAbove ? 1 : 2 });
    }
  }
  return examples;
}

// The `claude` CLI sometimes wraps the entire report in a ```markdown fence.
// Returns the line that closes the wrapper opened at `openIdx`, or -1.
//
// The close is the LAST bare fence of the text, not the first one that fits:
// models put blocks with a fence of the same length inside the wrapper. When the
// report goes on after that fence, the fence belongs to an inner block and the
// wrapper has no close; a cut there would lose the findings after it. The lines
// below the last bare fence need no marks: no block can close there. An example
// block is no wrapper.
function findWrapperClose(lines: string[], openIdx: number, examples: Set<number>): number {
  const open = parseMarkdownFence(lines[openIdx]);
  if (!open || examples.has(openIdx)) return -1;

  let closeIdx = lines.length - 1;
  while (closeIdx > openIdx && !isBareFence(parseFenceLine(lines[closeIdx]))) closeIdx--;
  if (closeIdx === openIdx || !closesFence(open, parseFenceLine(lines[closeIdx]))) return -1;

  for (let i = closeIdx + 1; i < lines.length; i++) {
    if (isFindingTitle(lines[i]) || COVERAGE_END_PATTERN.test(lines[i].trim())) return -1;
  }
  return closeIdx;
}

// CLI engines (especially `claude`) sometimes emit a stream-of-consciousness
// preamble before the actual report — "Let me write it", reasoning prose, even
// stray `<system-reminder>` leaks from their own runtime. Anchor on the real
// report start and discard everything above it.
//
// The strongest start in the text wins: frontmatter, then the first `# Title`
// (it keeps the severity table that often sits between the title and the
// findings), then the first finding heading. A line inside a block is no start.
//
// The one exception is a Markdown block that holds a start of its own: it can be
// the wrapper of the whole report, and then the preamble stops at its opening
// line. It is only an example when the text has a stronger start, or when the
// report has already started above it. A block with a section heading and a finding
// is the report itself when only prose stands above it, whatever its headings are.
function skipPreamble(markdown: string): string {
  const lines = markdown.split("\n");
  const kinds = markBlockLines(lines);
  const examples = findExampleBlocks(lines, kinds);

  let text: ReportStart = { rank: REPORT_START.NONE, index: lines.length };
  let block: ReportStart = { rank: REPORT_START.NONE, index: -1 };
  let markdownFenceIdx = -1;
  let findingAbove = false;
  let firstTitleIdx = -1;
  let contentAbove = false;
  let reportBlockIdx = -1;
  let blockHas = { section: false, finding: false };

  for (let i = 0; i < lines.length; i++) {
    if (kinds[i] === "delimiter") {
      markdownFenceIdx = parseMarkdownFence(lines[i]) ? i : -1;
      blockHas = { section: false, finding: false };
      continue;
    }
    const inText = kinds[i] === "text";
    if (!inText && markdownFenceIdx === -1) continue;

    const rank = reportStartRank(lines, kinds, i);
    if (inText) {
      if (rank === REPORT_START.FRONTMATTER) return lines.slice(i).join("\n");
      if (rank < text.rank) text = { rank, index: i };
      findingAbove ||=
        rank === REPORT_START.FINDING || LEGACY_FINDING_HEADER_PATTERN.test(lines[i]);
      if (firstTitleIdx === -1 && isFindingTitle(lines[i])) firstTitleIdx = i;
      contentAbove ||= isReportContent(lines[i]);
      continue;
    }
    blockHas.section ||= SECTION_HEADING_PATTERN.test(lines[i]);
    blockHas.finding ||= isFindingTitle(lines[i]);
    const isReport = blockHas.section && blockHas.finding && !examples.has(markdownFenceIdx);
    if (reportBlockIdx === -1 && !contentAbove && isReport) reportBlockIdx = markdownFenceIdx;
    // Reasoning prose can have headings of its own above a wrapper. Only
    // frontmatter tells that wrapper from an example under the report title.
    const canWrap =
      rank === REPORT_START.FRONTMATTER ? !findingAbove : text.rank === REPORT_START.NONE;
    if (canWrap && rank < block.rank) block = { rank, index: markdownFenceIdx };
  }

  if (reportBlockIdx !== -1 && findWrapperClose(lines, reportBlockIdx, examples) !== -1) {
    return lines.slice(reportBlockIdx).join("\n");
  }
  // A block with no close as a wrapper still starts the report when it comes
  // first: it is opaque, and a cut below it would hide that something was lost.
  if (block.index !== -1) {
    const startsInBlock =
      findWrapperClose(lines, block.index, examples) === -1
        ? block.rank < text.rank && block.index < text.index
        : block.rank <= text.rank;
    if (startsInBlock) return lines.slice(block.index).join("\n");
  }
  if (text.rank >= REPORT_START.OTHER) return markdown;
  // A title in another form can stand above the first contract title. The parser
  // must see it, to report that it opened no finding.
  const startIdx = text.rank === REPORT_START.FINDING ? firstTitleIdx : text.index;
  return lines.slice(startIdx).join("\n");
}

// Removes the Markdown wrapper when it encloses the whole report. Without its
// close nothing is removed, and the line opens a normal block.
function unwrapReport(markdown: string): string {
  const lines = markdown.split("\n");
  const openIdx = lines.findIndex((line) => line.trim() !== "");
  if (openIdx === -1) return markdown;
  const examples = findExampleBlocks(lines, markBlockLines(lines));
  const closeIdx = findWrapperClose(lines, openIdx, examples);
  return closeIdx === -1 ? markdown : lines.slice(openIdx + 1, closeIdx).join("\n");
}

// Some claude_cli runs wrap *only* the YAML frontmatter in a bare ``` fence:
//
//   ```
//   ---
//   grade: B
//   ---
//   ```
//
//   # Report ...
//
// `skipPreamble` treats the bare fence as code, so the frontmatter is
// ignored and the document is misdetected as legacy format — which disables the
// `**Risk:**`→description fallback and loses every finding description. Strip the
// two fence markers around an audit frontmatter block so the frontmatter sits
// inline again. Conservative: only fires when the very first non-blank line is a
// bare ``` immediately wrapping a `---`-delimited block with audit keys.
const FENCED_FRONTMATTER_KEY_PATTERN =
  /^(grade|score|audit_id|audit_date|domain|severity_counts):/m;
function unwrapFencedFrontmatter(markdown: string): string {
  const lines = markdown.split("\n");

  let open = 0;
  while (open < lines.length && lines[open].trim() === "") open++;
  if (open >= lines.length || !/^```\s*$/.test(lines[open])) return markdown;
  if (lines[open + 1]?.trim() !== "---") return markdown;

  let fmClose = -1;
  for (let i = open + 2; i < lines.length; i++) {
    if (/^```/.test(lines[i])) break; // a fence before the closing --- → not our shape
    if (lines[i].trim() === "---") {
      fmClose = i;
      break;
    }
  }
  if (fmClose === -1) return markdown;

  const fmBody = lines.slice(open + 1, fmClose).join("\n");
  if (!FENCED_FRONTMATTER_KEY_PATTERN.test(fmBody)) return markdown;

  let fenceClose = fmClose + 1;
  while (fenceClose < lines.length && lines[fenceClose].trim() === "") fenceClose++;
  if (fenceClose >= lines.length || !/^```\s*$/.test(lines[fenceClose])) {
    return markdown;
  }

  // Drop the opening (open) and closing (fenceClose) fence markers; keep
  // everything else, including the frontmatter now sitting inline.
  return [
    ...lines.slice(0, open),
    ...lines.slice(open + 1, fenceClose),
    ...lines.slice(fenceClose + 1),
  ].join("\n");
}

export function parseAuditResult(
  rawMarkdown: string,
  opts?: { allowedCategories?: readonly AuditDomain[] }
): ParsedResult {
  const markdown = unwrapReport(skipPreamble(unwrapFencedFrontmatter(rawMarkdown)));
  // Marked on the text that is left: the wrapper changes what is inside a block.
  const lines = markdown.split("\n");
  const kinds = markBlockLines(lines);
  const isNewFormat = hasYamlFrontmatter(markdown);

  let grade: string | null;
  let score: number | null;

  if (isNewFormat) {
    grade = parseYamlGrade(markdown);
    score = null;
  } else {
    // Try flexible grade first (handles CLI conversational output), then legacy
    grade = parseYamlGrade(markdown); // includes flexible pattern
    if (!grade) {
      const gradeMatch = markdown.match(LEGACY_GRADE_PATTERN);
      grade = gradeMatch ? gradeMatch[1].toUpperCase() : null;
    }
    const scoreMatch = markdown.match(SCORE_PATTERN);
    score = scoreMatch ? parseInt(scoreMatch[1], 10) : parseInlineScore(markdown);
  }

  const { findings, ...importCounts } = parseFindings(
    lines,
    kinds,
    isNewFormat,
    opts?.allowedCategories
  );
  const summary = parseSummary(markdown);
  // Try severity counts for all formats (CLI output often includes tables)
  const severityCounts = parseSeverityCounts(lines, kinds);
  const declaredTotal = severityCounts
    ? Object.values(severityCounts).reduce((sum, count) => sum + count, 0)
    : null;
  const comparisonCounts = parseComparisonCounts(markdown);
  // `## Coverage` is persist-only (no UI yet) — failure to parse it
  // never fails the run, see parseCoverageSection.
  const coverage = parseCoverageSection(markdown);

  // Derive score from grade when not explicitly provided
  if (score === null && grade) {
    score = gradeToScore(grade);
  }

  log.debug("[Parser] Parsed audit result", {
    grade,
    score,
    summaryPresent: Boolean(summary),
    findingsCount: findings.length,
    format: isNewFormat ? "new" : "legacy",
    coveragePresent: coverage !== null,
  });

  return {
    grade,
    score,
    summary,
    findings,
    severityCounts,
    comparisonCounts,
    coverage,
    diagnostic: {
      ...importCounts,
      imported: findings.length,
      declaredTotal,
      zeroDeclared: declaredTotal === 0,
      endsWithCoverage: endsWithCoverage(lines, kinds),
    },
  };
}

// Sections that contain positive acknowledgments rather than real findings.
// Entries inside (e.g. `**I-01 — VAT rate centralized:**`) describe what is
// already working — we skip extraction until a different section begins.
const POSITIVE_SECTION_PATTERN =
  /^ {0,3}#{1,3}\s*(?:Info Observations|Positive\s+(?:Observations|Findings|Notes)|Strengths|Acknowledg(?:e)?ments|What['']?s\s+(?:Working|Good))/i;
const ANY_HEADING_PATTERN = /^ {0,3}#{1,3}\s+\S/;

interface FindingTitle {
  form: "contract" | "compact" | "legacy";
  finding: Partial<ParsedFinding>;
}

function refAndSeverity(prefix: string, num: string): Partial<ParsedFinding> {
  const letter = prefix.toUpperCase();
  return {
    findingRef: `${letter}-${num.padStart(2, "0")}`,
    severity: parseSeverity(SEVERITY_PREFIX_MAP[letter] || "INFO"),
  };
}

/**
 * The title of a compact finding, from the text after its ID. The first `**`
 * left closes the bold text, before or after the title.
 *
 * Older imports stored the title without this step, so the recovery script
 * applies it to a stored title before it compares the two.
 */
export function cleanCompactTitle(text: string): string {
  return text
    .replace("**", "")
    .replace(/^\s*(?:[:·—–]\s*|-\s+)*/, "")
    .trim();
}

function parseFindingTitle(line: string): FindingTitle | null {
  // ### H-01: Title
  const contract = NEW_FINDING_ID_PATTERN.exec(line);
  if (contract) {
    const finding = { ...refAndSeverity(contract[1], contract[2]), title: contract[3].trim() };
    return { form: "contract", finding };
  }

  // **H-01:** description (single line)
  const compact = COMPACT_FINDING_PATTERN.exec(line);
  if (compact) {
    const text = cleanCompactTitle(compact[3]);
    // Try to extract file path from backticks
    const fileInline = text.match(/`([^`]+\.\w+(?::\d+(?:-\d+)?)?)`/);
    const finding = {
      ...refAndSeverity(compact[1], compact[2]),
      title: text,
      description: text,
      ...cleanFilePath(fileInline?.[1]),
    };
    return { form: "compact", finding };
  }

  // ### [HIGH] — Title
  const legacy = LEGACY_FINDING_HEADER_PATTERN.exec(line);
  if (legacy) {
    const finding = { severity: parseSeverity(legacy[1]), title: legacy[2].trim() };
    return { form: "legacy", finding };
  }

  return null;
}

type LabelledField = "category" | "filePath" | "description" | "suggestion" | "codeSnippet";

// A finding while its lines are read.
interface FindingDraft {
  finding: Partial<ParsedFinding>;
  // When a `**Details:**`/`**Description:**`/`**Remediation:**` label has no
  // inline value, its body spans the following lines as a block. Accumulate it
  // here, tagged with the target field; code fences are excluded (they feed
  // codeSnippet instead).
  block: { field: "description" | "suggestion"; lines: string[] } | null;
  labelled: Set<LabelledField>;
  /** A title that opened no finding stands in the body, above the next line. */
  belowOtherTitle: boolean;
  /** Such a title has fields of its own, so no later field is for this finding. */
  fieldsEnded: boolean;
}

function openDraft(title: FindingTitle): FindingDraft {
  return {
    finding: title.finding,
    block: null,
    labelled: new Set(),
    belowOtherTitle: false,
    fieldsEnded: false,
  };
}

// Below a title that opened no finding, a label can belong to either of the two.
// One that the finding already has belongs to that title, and must not replace
// the value of the finding.
function takeField(draft: FindingDraft, field: LabelledField): boolean {
  if (draft.fieldsEnded || (draft.belowOtherTitle && draft.labelled.has(field))) return false;
  draft.labelled.add(field);
  return true;
}

function labelledFieldOf(line: string): LabelledField | null {
  if (CATEGORY_PATTERN.test(line)) return "category";
  if (FILE_LABEL_PATTERN.test(line)) return "filePath";
  if (DESC_BLOCK_LABEL_PATTERN.test(line) || RISK_PATTERN.test(line)) return "description";
  return SUGGESTION_LABEL_PATTERN.test(line) ? "suggestion" : null;
}

// Does the title at `titleIdx`, which opened no finding, have the fields below it?
//
// Only a compact line in the body can be a mention: in an open block, or right below
// the text of the description. The fields below a mention go on with the finding
// above. Any other title starts a finding of its own, and so does a compact line with
// a `File` or `Category` label below it, or with a label that the finding above has.
// The lines of a title end at the next title or heading, so each line is read once.
function hasOwnFields(
  title: FindingTitle,
  lines: string[],
  kinds: BlockLineKind[],
  titleIdx: number,
  above: FindingDraft
): boolean {
  const belowText = Boolean(above.finding.description) && lines[titleIdx - 1].trim() !== "";
  if (title.form !== "compact" || !(above.block || belowText)) return true;

  for (let i = titleIdx + 1; i < lines.length; i++) {
    if (kinds[i] !== "text") continue;
    if (HEADING_PATTERN.test(lines[i].trim()) || parseFindingTitle(lines[i])) return false;
    const field = labelledFieldOf(lines[i]);
    if (field === "filePath" || field === "category") return true;
    if (field && (above.labelled.has(field) || above.finding[field])) return true;
  }
  return false;
}

function flushBlock(draft: FindingDraft): void {
  if (draft.block) {
    const text = draft.block.lines
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (text) draft.finding[draft.block.field] = text;
  }
  draft.block = null;
}

// Reads one body line, outside code blocks, into the finding.
function readBodyLine(draft: FindingDraft, line: string, isNewFormat: boolean): void {
  const { finding } = draft;

  // A new field label ends any open block before it's handled.
  if (draft.block && FIELD_LABEL_PATTERN.test(line)) {
    flushBlock(draft);
  }

  const categoryMatch = line.match(CATEGORY_PATTERN);
  if (categoryMatch) {
    if (takeField(draft, "category")) finding.category = categoryMatch[1].trim();
    return;
  }

  // Preserve the whole sensitive field for the runner's omission and hash.
  // Parsing separators or stripping quotes first can hide an assignment.
  const fileLabel = FILE_LABEL_PATTERN.exec(line);
  if (fileLabel) {
    const rawField = line.slice(fileLabel.index + fileLabel[0].length).trim();
    // Start at the literal marker. An unanchored leading whitespace
    // quantifier would rescan each suffix of a long run of spaces.
    const marker = /\(line\s*\d+\)$/i.exec(rawField);
    const pathField = marker && marker.index > 0 && /\s/.test(rawField[marker.index - 1])
      ? rawField.slice(0, marker.index).trimEnd() : rawField;
    const rawPath = pathField.replace(/^`(.*)`$/, "$1");
    if (redactSecrets(rawPath).changed) {
      if (takeField(draft, "filePath")) {
        finding.filePath = rawPath;
        finding.lineNumber = null;
      }
      return;
    }
  }
  const fileMatch = line.match(FILE_PATTERN);
  if (fileMatch) {
    if (takeField(draft, "filePath")) {
      Object.assign(finding, cleanFilePath(fileMatch[1], fileMatch[2] ?? fileMatch[3]));
    }
    return;
  }

  // Description / Details — an inline value, or the start of a multi-line
  // block whose body follows on subsequent lines.
  const descLabelMatch = line.match(DESC_BLOCK_LABEL_PATTERN);
  if (descLabelMatch) {
    readLabelledText(draft, "description", descLabelMatch[1]);
    return;
  }

  const suggestionLabelMatch = line.match(SUGGESTION_LABEL_PATTERN);
  if (suggestionLabelMatch) {
    readLabelledText(draft, "suggestion", suggestionLabelMatch[1]);
    return;
  }

  // New format historically reused **Risk:** as the description. Keep that as a
  // fallback, but skip it when the value is just a severity keyword — the real
  // body then lives under **Details:** (accumulated into the block below).
  if (isNewFormat && !finding.description && !draft.block && !draft.fieldsEnded) {
    const riskMatch = line.match(RISK_PATTERN);
    if (riskMatch && !SEVERITY_WORD_PATTERN.test(riskMatch[1].trim())) {
      finding.description = riskMatch[1].trim();
      return;
    }
  }

  // Inside an open block: accumulate prose.
  draft.block?.lines.push(line);
}

function readLabelledText(
  draft: FindingDraft,
  field: "description" | "suggestion",
  value: string
): void {
  draft.block = null;
  if (!takeField(draft, field)) return;
  const inline = value.trim();
  if (inline) {
    draft.finding[field] = inline;
  } else {
    draft.block = { field, lines: [] };
  }
}

interface ParsedFindings
  extends Pick<
    ImportDiagnostic,
    "openers" | "exactDuplicates" | "legacyCollapsed" | "skippedPositive" | "unimportedRefs"
  > {
  findings: ParsedFinding[];
}

function parseFindings(
  lines: string[],
  kinds: BlockLineKind[],
  isNewFormat: boolean,
  allowedCategories?: readonly AuditDomain[]
): ParsedFindings {
  // With one title in the contract form, no other form opens a finding (ADR-48).
  // Such a line stays in the body, and its ID goes to `unimportedRefs`.
  const contractOnly = lines.some(
    (line, i) => kinds[i] === "text" && NEW_FINDING_ID_PATTERN.test(line)
  );

  const findings: ParsedFinding[] = [];
  let openers = 0;
  let skippedPositive = 0;

  let currentFinding: FindingDraft | null = null;
  let inCodeBlock = false;
  let codeLines: string[] = [];
  let inPositiveSection = false;

  // Titles with an ID that opened no finding. Each one reads its own lines, down
  // to the next title or heading, to find out if it only repeats a finding.
  const candidates: FindingDraft[] = [];
  let textCandidate: FindingDraft | null = null;
  let codeCandidate: FindingDraft | null = null;

  const openCandidate = (title: FindingTitle): FindingDraft | null => {
    if (!title.finding.findingRef) return null;
    const candidate = openDraft(title);
    candidates.push(candidate);
    return candidate;
  };

  // Finalize the in-progress finding (flushing any open block first) before
  // starting the next one or ending the document.
  const commitCurrent = () => {
    if (currentFinding) {
      flushBlock(currentFinding);
      findings.push(completeFinding(currentFinding.finding, allowedCategories));
    }
    currentFinding = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (kinds[i] === "delimiter") {
      if (inCodeBlock && currentFinding && takeField(currentFinding, "codeSnippet")) {
        currentFinding.finding.codeSnippet = codeLines.join("\n");
      }
      inCodeBlock = !inCodeBlock;
      codeLines = [];
      codeCandidate = null;
      continue;
    }

    const title = parseFindingTitle(line);

    if (kinds[i] === "code") {
      codeLines.push(line);
      if (title) {
        codeCandidate = openCandidate(title);
      } else if (HEADING_PATTERN.test(line.trim())) {
        codeCandidate = null;
      } else if (codeCandidate) {
        readBodyLine(codeCandidate, line, isNewFormat);
      }
      continue;
    }

    // Section tracking — entering/leaving positive-observations zone.
    // An INFO title in the zone is one more thing that works. A title with another
    // severity is a real finding, so it ends the zone like any heading.
    const isStrength = inPositiveSection && title?.finding.severity === "INFO";
    if (ANY_HEADING_PATTERN.test(line) && !isStrength) {
      // Any heading ends an open block (the prose body is over).
      if (currentFinding) flushBlock(currentFinding);
      // Different heading ends the positive section; the heading itself is
      // still processed below (it might be the next real finding header).
      inPositiveSection = POSITIVE_SECTION_PATTERN.test(line);
      if (inPositiveSection) {
        commitCurrent();
        textCandidate = null;
        continue;
      }
    }

    if (inPositiveSection) {
      if (title) {
        openers++;
        skippedPositive++;
      }
      continue;
    }

    if (title && (title.form === "contract" || !contractOnly)) {
      commitCurrent();
      openers++;
      currentFinding = openDraft(title);
      textCandidate = null;
      continue;
    }

    if (title) {
      textCandidate = openCandidate(title);
      if (currentFinding) {
        currentFinding.belowOtherTitle = true;
        currentFinding.fieldsEnded ||= hasOwnFields(title, lines, kinds, i, currentFinding);
      }
    } else if (HEADING_PATTERN.test(line.trim())) {
      textCandidate = null;
    } else if (textCandidate) {
      readBodyLine(textCandidate, line, isNewFormat);
    }

    if (currentFinding) readBodyLine(currentFinding, line, isNewFormat);
  }

  commitCurrent();

  const deduped = dedupeFindings(findings);
  return {
    ...deduped,
    openers,
    skippedPositive,
    unimportedRefs: unimportedRefs(candidates, deduped.findings),
  };
}

// The same ID alone does not prove that a title repeats an imported finding:
// models reuse numbers. A title with no file stays on the list, because its
// identity cannot be confirmed.
function unimportedRefs(candidates: FindingDraft[], imported: ParsedFinding[]): string[] {
  const identities = new Set(imported.map(findingIdentity));
  const refs: string[] = [];
  for (const candidate of candidates) {
    flushBlock(candidate);
    const identity = completeIdentity(candidate.finding);
    const confirmed = identity.filePath !== null && identities.has(findingIdentity(identity));
    if (identity.findingRef && !confirmed) refs.push(identity.findingRef);
  }
  return refs;
}

// A value qualifies as a file path if it contains a slash (`src/foo`) OR ends
// with a sensible extension (`package.json`, `schema.prisma`). This rejects
// scope descriptions like "Multiple cron files" or "All five rate-limiter files"
// that LLMs sometimes drop into the `**File:**` slot.
function isPathLike(s: string): boolean {
  if (s.includes("/")) return true;
  if (/\.[A-Za-z0-9]{1,12}$/.test(s)) return true;
  // Dotfiles: `.gitignore`, `.eslintrc`, `.editorconfig`
  if (/^\.[\w-]+$/.test(s)) return true;
  return false;
}

function cleanFilePath(rawPath: string | null | undefined, rawLine?: string): {
  filePath: string | null;
  lineNumber: number | null;
} {
  if (!rawPath) return { filePath: null, lineNumber: null };

  // The lookbehinds start a match only at the start of a run. Without them a long
  // run in the middle of the value is rescanned from each of its characters.
  const cleaned = rawPath
    .replace(/`/g, "")
    .replace(/^[\[<]+|(?<![\]>])[\]>]+$/g, "") // bracket / angle wrappers some engines add
    .replace(/^['"]+|(?<!['"])['"]+$/g, "")    // quote wrappers
    .replace(/(?<![,;])[,;]+$/, "")
    .trim();

  if (
    !cleaned ||
    /^(multiple|all|n\/a|none|repository|project|infrastructure|transitive)\b/i.test(cleaned) ||
    /^~?\d+\+?$/i.test(cleaned) ||
    !isPathLike(cleaned)
  ) {
    return { filePath: null, lineNumber: null };
  }

  const inlineLine = cleaned.match(/:(\d+)(?:[-–—]\d+)?$/);
  const filePath = cleaned.replace(/:\d+(?:[-–—]\d+)?$/, "");
  const lineNumber = rawLine ?? inlineLine?.[1];

  return {
    filePath,
    lineNumber: lineNumber ? parseInt(lineNumber, 10) : null,
  };
}

// When a finding has no `**File:**` line, scan its title/description for an
// inline backtick-wrapped path (`` `src/foo.ts:42` ``). Conservative: requires
// at least one `/` so we never mistake JS identifiers like `process.env` or
// `console.log` for file paths.
const INLINE_PATH_EXTENSIONS =
  "ts|tsx|js|jsx|mjs|cjs|md|mdx|json|prisma|ya?ml|css|scss|html?|sh|sql|env|toml|lock";
const INLINE_PATH_PATTERN = new RegExp(
  `\`([\\w.\\-\\[\\]]*/[\\w./\\-\\[\\]]*\\.(?:${INLINE_PATH_EXTENSIONS}))(?::(\\d+)(?:[-–—]\\d+)?)?\``,
  "i",
);
function tryExtractInlinePath(text: string | null | undefined): {
  filePath: string | null;
  lineNumber: number | null;
} {
  if (!text) return { filePath: null, lineNumber: null };
  const m = text.match(INLINE_PATH_PATTERN);
  if (!m) return { filePath: null, lineNumber: null };
  return cleanFilePath(m[1], m[2]);
}

// The identity of a finding inside one report. Two findings are the same only
// when the ID, the normalized title and the file are all the same (ADR-49).
export function findingIdentity(
  finding: Pick<ParsedFinding, "findingRef" | "title" | "filePath">
): string {
  return JSON.stringify([
    finding.findingRef ?? "",
    finding.title.toLowerCase().replace(/\s+/g, " ").trim(),
    finding.filePath ?? "",
  ]);
}

// Merges exact duplicates only. A finding with no ID has just its title and file,
// so there the most severe one stays, in the place of the first.
function dedupeFindings(
  findings: ParsedFinding[]
): Pick<ParsedFindings, "findings" | "exactDuplicates" | "legacyCollapsed"> {
  const kept = new Map<string, ParsedFinding>();
  let exactDuplicates = 0;
  let legacyCollapsed = 0;

  for (const finding of findings) {
    const identity = findingIdentity(finding);
    const existing = kept.get(identity);
    if (!existing) {
      kept.set(identity, finding);
    } else if (finding.findingRef) {
      exactDuplicates++;
    } else {
      legacyCollapsed++;
      if (severityOrder.indexOf(finding.severity) < severityOrder.indexOf(existing.severity)) {
        kept.set(identity, finding);
      }
    }
  }

  return { findings: [...kept.values()], exactDuplicates, legacyCollapsed };
}

// Validates a finding's raw `**Category:**` value against
// the allowed sub-tags for the prompt's domain (`[domain]` — see
// `allowedCategoriesFor`). Missing, unrecognized, or "fence enforcement"
// values (a valid domain name that is NOT the domain being audited) all fall
// back to "General" with a warn log. The run never fails on this —
// "zero General" is a quality target measured offline, not a runtime
// invariant here.
//
// `allowedCategories` itself is optional: 8 of `parseAuditResult`'s
// call-sites are scripts with no domain context (reparse tooling, quality
// checks, experiments) and never pass `opts`. Without it, the raw value
// passes through untouched — today's behavior, preserved for backward
// compatibility.
function validateCategory(
  rawCategory: string | undefined,
  allowedCategories: readonly AuditDomain[] | undefined,
  findingRef: string | null
): string {
  const trimmed = (rawCategory ?? "").trim();

  if (!allowedCategories) {
    return trimmed || "General";
  }

  if (!trimmed) {
    log.warn("[Parser] Finding is missing a Category field; defaulting to General", {
      findingRef,
      allowedCategories,
    });
    return "General";
  }

  const match = allowedCategories.find(
    (allowed) => allowed.toUpperCase() === trimmed.toUpperCase()
  );
  if (!match) {
    log.warn(
      "[Parser] Finding Category is not an allowed sub-tag for this domain; defaulting to General",
      {
        rawValue: logPreview(trimmed),
        allowedCategories,
        findingRef,
      }
    );
    return "General";
  }

  return match;
}

// The part of a finding that `findingIdentity` reads, after the fallbacks. A title
// that opened no finding goes through it too, so both compare on equal terms.
function completeIdentity(
  partial: Partial<ParsedFinding>
): Pick<ParsedFinding, "findingRef" | "title" | "filePath" | "lineNumber"> {
  let filePath = partial.filePath || null;
  let lineNumber = partial.lineNumber || null;
  if (!filePath) {
    // The body keeps the line of a title that opened no finding. A path in it
    // is the file of that title.
    const ownLines = partial.description?.split("\n").filter((line) => !parseFindingTitle(line));
    const fromDesc = tryExtractInlinePath(ownLines?.join("\n"));
    const inline = fromDesc.filePath
      ? fromDesc
      : tryExtractInlinePath(partial.title);
    if (inline.filePath) {
      filePath = inline.filePath;
      lineNumber = lineNumber ?? inline.lineNumber;
    }
  }
  return {
    findingRef: partial.findingRef || null,
    title: partial.title || "Untitled finding",
    filePath,
    lineNumber,
  };
}

function completeFinding(
  partial: Partial<ParsedFinding>,
  allowedCategories?: readonly AuditDomain[]
): ParsedFinding {
  const { findingRef, title, filePath, lineNumber } = completeIdentity(partial);
  // Leave ordinary fields intact for callers that need the raw parse. A cut
  // could discard the closing quote or the @ of a connection string, so check
  // the whole body first if any field would be truncated.
  const body = {
    description: partial.description ?? "",
    codeSnippet: partial.codeSnippet ?? null,
    suggestion: partial.suggestion ?? null,
  };
  const needsCap = Object.values(body).some((text) => text !== null && text.length > TEXT_FIELD_MAX_CHARS);
  return {
    severity: partial.severity || FindingSeverity.INFO,
    category: validateCategory(
      partial.category,
      allowedCategories,
      findingRef
    ),
    title,
    ...(needsCap ? redactAndCapFindingBody(body) : body),
    filePath,
    lineNumber,
    findingRef,
  };
}

const GRADE_SCORES: Record<string, number> = {
  "A++": 100, "A+": 98, A: 95, "A-": 92,
  "B+": 88, B: 85, "B-": 82,
  "C+": 78, C: 75, "C-": 72,
  "D+": 68, D: 65, "D-": 62,
  E: 40, F: 40,
};

function gradeToScore(grade: string): number | null {
  const clean = grade.replace(/\*/g, "").trim();
  return GRADE_SCORES[clean] ?? null;
}

function parseSeverity(raw: string): FindingSeverity {
  switch (raw.toUpperCase()) {
    case "CRITICAL":
      return FindingSeverity.CRITICAL;
    case "HIGH":
      return FindingSeverity.HIGH;
    case "MEDIUM":
      return FindingSeverity.MEDIUM;
    case "LOW":
      return FindingSeverity.LOW;
    default:
      return FindingSeverity.INFO;
  }
}

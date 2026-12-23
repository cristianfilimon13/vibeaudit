import { constants as fsConstants, type Stats } from "fs";
import { readFile, stat, lstat, realpath, readdir, open, readlink } from "fs/promises";
import type { FileHandle } from "fs/promises";
import { join, dirname, basename, extname, posix, resolve, sep } from "path";
import type { ClaudeKeySource } from "./anthropic-key";
import { type AuditEngine, resolveAuditBackend } from "./backend";
import { isCliEngine } from "./engine-helpers";
import { publicFailureText } from "./failure-text";
import { getQualityModel } from "./models";
import { priceOpenRouterCall } from "./openrouter-pricing";
import { sendQualityPrompt } from "./quality-llm";
import { queryGraphStore, GraphDbNotFoundError } from "./graph/query";
import { CallCap, ReviewerBudget } from "./refinement/reviewer/budget";
import { RESCAN_BATCH_SIZE } from "./rescan-batches";
import { redactSecrets, redactThenCap } from "./secret-redaction";
import { resolveContainedPath } from "./tools/contained-path";
import { Prisma } from "@/generated/prisma";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { estimateCost } from "@/lib/usage/pricing";
import { recordUsage } from "@/lib/usage/record";

// --- Types ---

export interface FindingForRescan {
  id: string;
  title: string;
  description: string;
  filePath: string | null;
  lineNumber: number | null;
  codeSnippet: string | null;
  suggestion: string | null;
  severity: string;
  findingRef: string | null;
}

/**
 * Cited evidence the model relied on for its verdict. A FIXED verdict MUST carry
 * a non-empty evidence object (file + quote) — `parseRescanResponse` downgrades any
 * uncited FIXED to STILL_PRESENT so we never claim a fix we could not point to.
 * `verifyFixedVerdicts` then checks the citation against the repository.
 * A deleted vulnerable file is a valid fix: the model cites the finding's own
 * file with `quote: "file removed"`.
 */
export interface RescanEvidence {
  file: string;
  line?: number;
  quote: string;
}

export interface RescanResult {
  findingId: string;
  verdict: "FIXED" | "STILL_PRESENT" | "PARTIALLY_FIXED";
  confidence: "HIGH" | "MEDIUM" | "LOW";
  reasoning: string;
  evidence: RescanEvidence | null;
  /**
   * The check did not run to a verdict (CLI error, timeout, unreadable answer).
   * `verdict` is then only the conservative default that reconcile needs; nobody
   * looked at the code. `reasoning` holds the cause.
   */
  failed?: boolean;
}

export interface RescanUsageContext {
  userId?: string;
  projectId?: string;
  auditRunId?: string;
  trigger: "reconcile" | "manual_recheck";
}

export interface RescanOptions {
  engine?: AuditEngine;
  /**
   * Engine model id for multi-model engines (OpenRouter). Threaded into the
   * quality call and used to price the usage row via `priceOpenRouterCall` at
   * OpenRouter prices. Only a model with no OpenRouter price gets the
   * conservative price, flagged `pricingFallback` on the row. Ignored by
   * single-model engines.
   */
  model?: string;
  usage?: RescanUsageContext;
  /**
   * Key source for the API path. When `keySource === "byok"` the quality call
   * runs on the user's key and is recorded as $0 platform spend (same as CLI).
   */
  keyConfig?: { keySource: ClaudeKeySource; apiKey?: string };
  /** Defaults to env `AUDIT_RECONCILE_RESCAN_BUDGET_USD`. 0 disables the cap. */
  budgetUsd?: number;
  /** Once aborted, the call in flight is canceled, no batch is sent and the reason is thrown. */
  signal?: AbortSignal;
  /**
   * The project's graph store, read for the call-sites of a flagged symbol.
   * Missing or `null`: no graph, and neighbors fall back to same-directory siblings.
   */
  graphDbPath?: string | null;
}

/**
 * Return shape of {@link rescanFindings}. Mirrors `SemanticMatchResult` so
 * both reconcile budget steps read identically: `results` holds verdicts for the
 * batches actually sent; findings skipped when the budget ran out are simply
 * absent (reconcile's `verdicts.get(id) ?? STILL_PRESENT` default degrades them
 * conservatively), with their count surfaced in `droppedDueToBudget`. Findings
 * skipped at the call cap are absent the same way, counted in
 * `droppedDueToCallCap`. `costUsd`
 * is the notional cost (estimateCost over real tokens, Decimal string) for
 * telemetry only — NOT the actual billed amount; CLI/BYOK contribute $0.
 */
export interface RescanRunResult {
  results: RescanResult[];
  droppedDueToBudget: number;
  droppedDueToCallCap: number;
  costUsd: string;
}

// --- System prompt ---

const RESCAN_SYSTEM_PROMPT = `You are an expert code auditor performing fix verification. You are given a list of audit findings that were previously identified and may have been fixed. Your job is to check the current code and determine if each finding has actually been fixed.

For each finding, examine the referenced file and code location. Consider:
- Has the specific issue described been addressed?
- The fix may live in a DIFFERENT file than the flagged location (e.g. at a call-site). When "possible fix locations" are provided, check them before concluding STILL_PRESENT.
- If the file no longer exists (marked FILE NOT FOUND), consider it fixed — the vulnerable code was removed.
- If a file is marked FILE UNREADABLE, it still exists and does not prove a fix: answer STILL_PRESENT for its finding, unless another file you were given shows the fix.
- If the finding is architectural/conceptual (no specific file), assess based on the available code context.

IMPORTANT: Respond with ONLY a JSON object. No markdown, no code fences, no explanation outside the JSON.

{
  "results": [
    {
      "findingId": "<the finding ID provided>",
      "verdict": "FIXED" | "STILL_PRESENT" | "PARTIALLY_FIXED",
      "confidence": "HIGH" | "MEDIUM" | "LOW",
      "reasoning": "<brief one-sentence explanation>",
      "evidence": { "file": "<path you relied on>", "line": <number, optional>, "quote": "<the code line/snippet proving your verdict>" }
    }
  ]
}

Verdict definitions:
- FIXED: The issue has been fully addressed in the current code.
- STILL_PRESENT: The issue remains in the current code, essentially unchanged.
- PARTIALLY_FIXED: Some aspects were addressed but the core issue remains.

EVIDENCE RULE: A "FIXED" verdict MUST include a non-empty "evidence" object citing the exact file and code that proves the fix. Use the repository-relative path, and copy the quote exactly from that file: the quote is checked against the file, and a FIXED verdict whose quote is not in the file counts as STILL_PRESENT. If you cannot point to specific code, do NOT answer FIXED — answer STILL_PRESENT. For a removed file, cite the finding's own file: { "file": "<the finding's file path>", "quote": "file removed" }. Evidence is optional for STILL_PRESENT / PARTIALLY_FIXED.`;

// --- Targeted context builder ---

const MAX_FILE_SIZE = 100_000;

// A bare `resolved.startsWith(root)` lets a sibling like `/repo-evil`
// pass the `/repo` check. Require an exact match or a real path-separator
// boundary so only paths genuinely inside the repo are read.
function isWithinRoot(resolved: string, resolvedRoot: string): boolean {
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + sep);
}

// The error codes of a path that no longer exists. The prompt reads that block
// as a removed file, so any other read error keeps the file: it exists, and a
// failed read proves nothing about a fix.
const MISSING_PATH_CODES = new Set(["ENOENT", "ENOTDIR"]);

/** The block for a file whose read failed: removed, or still there but unreadable. */
function failedReadBlock(filePath: string, err: unknown): string {
  const code = errorCode(err);
  if (code !== undefined && MISSING_PATH_CODES.has(code)) {
    return `\n--- ${filePath} ---\n[FILE NOT FOUND — possibly renamed or deleted]\n`;
  }
  log.warn("[Rescan] Could not read file", { filePath, code });
  return `\n--- ${filePath} ---\n[FILE UNREADABLE — the file exists but could not be read]\n`;
}

export async function buildFindingContext(
  repoPath: string,
  filePaths: string[]
): Promise<string> {
  const resolvedRoot = await realpath(repoPath);
  let context = "";

  for (const filePath of filePaths) {
    const fullPath = join(repoPath, filePath);

    try {
      const resolved = await realpath(fullPath);
      if (!isWithinRoot(resolved, resolvedRoot)) {
        log.warn("[Rescan] Skipping path outside repo", { filePath, resolved });
        continue;
      }

      const fileStat = await stat(fullPath);
      if (fileStat.size > MAX_FILE_SIZE) {
        context += `\n--- ${filePath} ---\n[FILE TOO LARGE: ${fileStat.size} bytes]\n`;
        continue;
      }

      const content = await readFile(fullPath, "utf-8");
      context += `\n--- ${filePath} ---\n${content}\n`;
    } catch (err) {
      context += failedReadBlock(filePath, err);
    }
  }

  return context;
}

/**
 * Render a single file's context block, reusing a per-run cache so a file
 * referenced across multiple batches is read + rendered exactly once.
 * The cache key is the repo-relative path; the cached value is the fully
 * rendered block (content, `[FILE TOO LARGE]`, `[FILE NOT FOUND]`,
 * `[FILE UNREADABLE]`, or "" for a path that escaped the repo). Output is
 * byte-identical to buildFindingContext.
 */
async function getFileBlock(
  resolvedRoot: string,
  repoPath: string,
  filePath: string,
  cache: Map<string, string>
): Promise<string> {
  const cached = cache.get(filePath);
  if (cached !== undefined) return cached;

  const fullPath = join(repoPath, filePath);
  let block: string;
  try {
    const resolved = await realpath(fullPath);
    if (!isWithinRoot(resolved, resolvedRoot)) {
      log.warn("[Rescan] Skipping path outside repo", { filePath, resolved });
      block = "";
    } else {
      const fileStat = await stat(fullPath);
      if (fileStat.size > MAX_FILE_SIZE) {
        block = `\n--- ${filePath} ---\n[FILE TOO LARGE: ${fileStat.size} bytes]\n`;
      } else {
        const content = await readFile(fullPath, "utf-8");
        block = `\n--- ${filePath} ---\n${content}\n`;
      }
    }
  } catch (err) {
    block = failedReadBlock(filePath, err);
  }

  cache.set(filePath, block);
  return block;
}

/**
 * Assemble the per-batch context from individually cached file blocks. Mirrors
 * buildFindingContext's rendering exactly but draws each block from (or fills)
 * the per-run cache so cross-batch duplicate files are not re-read.
 */
async function buildBatchContextCached(
  resolvedRoot: string,
  repoPath: string,
  filePaths: string[],
  cache: Map<string, string>
): Promise<string> {
  let context = "";
  for (const filePath of filePaths) {
    context += await getFileBlock(resolvedRoot, repoPath, filePath, cache);
  }
  return context;
}

// --- Cross-file neighbor resolution (single-finding re-check only) ---

const MAX_NEIGHBORS = 2;
// Only callable-ish kinds: the code graph carries 'call' edges for these, not for
// interface/type/enum (a type symbol would yield an empty callers_of and waste the query).
const EXPORT_RE =
  /export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class)\s+([A-Za-z_$][\w$]*)/g;

/**
 * Resolve `repoPath/relPath` and confirm it stays within the repo root (same guard
 * buildFindingContext applies). Returns the joined path on success, null otherwise.
 */
async function safeRepoPath(repoPath: string, relPath: string): Promise<string | null> {
  const fullPath = join(repoPath, relPath);
  try {
    const [resolvedRoot, resolved] = await Promise.all([
      realpath(repoPath),
      realpath(fullPath),
    ]);
    // Separator-aware boundary (a sibling like `/repo-evil` must not pass).
    return isWithinRoot(resolved, resolvedRoot) ? fullPath : null;
  } catch {
    return null;
  }
}

/**
 * Resolve up to MAX_NEIGHBORS "possible fix locations" for a finding so a fix
 * that landed at a call-site (not the flagged file) is visible to the re-checker.
 * Strategy: parse the flagged file's primary export, ask the code graph for its
 * call-sites; fall back to same-directory siblings when the graph is unavailable.
 * Fully defensive — any failure degrades to single-file (returns []).
 */
async function resolveNeighborFiles(
  repoPath: string,
  graphDbPath: string | null,
  finding: FindingForRescan
): Promise<string[]> {
  if (!finding.filePath) return [];
  try {
    const primary = await extractPrimarySymbol(repoPath, finding.filePath, finding.lineNumber);
    if (primary) {
      const callers = await callerFilesOf(graphDbPath, finding.filePath, primary);
      if (callers.length > 0) return callers.slice(0, MAX_NEIGHBORS);
    }
    return await siblingFiles(repoPath, finding.filePath);
  } catch (err) {
    log.warn("[Rescan] Neighbor resolution failed; using single-file context", {
      filePath: finding.filePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** Pick the exported symbol whose declaration sits closest to `lineNumber`. */
async function extractPrimarySymbol(
  repoPath: string,
  filePath: string,
  lineNumber: number | null
): Promise<string | null> {
  const safePath = await safeRepoPath(repoPath, filePath);
  if (!safePath) return null;
  const fileStat = await stat(safePath);
  if (fileStat.size > MAX_FILE_SIZE) return null;
  const content = await readFile(safePath, "utf-8");
  const candidates: { name: string; line: number }[] = [];
  for (const match of content.matchAll(EXPORT_RE)) {
    const line = content.slice(0, match.index ?? 0).split("\n").length;
    candidates.push({ name: match[1], line });
  }
  if (candidates.length === 0) return null;
  if (lineNumber == null) return candidates[0].name;
  candidates.sort(
    (a, b) => Math.abs(a.line - lineNumber) - Math.abs(b.line - lineNumber)
  );
  return candidates[0].name;
}

/** Distinct caller files for `filePath:symbol` from the code graph (graph absent → []). */
async function callerFilesOf(
  graphDbPath: string | null,
  filePath: string,
  symbol: string
): Promise<string[]> {
  if (graphDbPath === null) return [];
  try {
    const out = await queryGraphStore(graphDbPath, {
      action: "callers_of",
      args: { symbol: `${filePath}:${symbol}`, limit: 5 },
    });
    const files = out.rows
      .map((r) => (typeof r.file === "string" ? r.file : null))
      .filter((f): f is string => f != null && f !== filePath);
    return [...new Set(files)];
  } catch (err) {
    if (err instanceof GraphDbNotFoundError) return [];
    throw err;
  }
}

/** Same-directory, same-extension source siblings (excludes tests + index files). */
async function siblingFiles(repoPath: string, filePath: string): Promise<string[]> {
  const dir = dirname(filePath);
  const ext = extname(filePath);
  const base = basename(filePath);
  const safeDir = await safeRepoPath(repoPath, dir);
  if (!safeDir) return [];
  const entries = await readdir(safeDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .filter(
      (n) =>
        n !== base &&
        extname(n) === ext &&
        !n.startsWith("index.") &&
        !/\.(test|spec)\./.test(n)
    )
    .slice(0, MAX_NEIGHBORS)
    .map((n) => (dir === "." ? n : `${dir}/${n}`));
}

// --- User message builder ---

function buildUserMessage(
  findings: FindingForRescan[],
  context: string | null,
  filePathsList: string[],
  neighborPaths: string[] = []
): string {
  let message = "## Verification Request\n\nPlease verify whether the following previously identified audit findings have been fixed in the current code.\n\n";

  for (let i = 0; i < findings.length; i++) {
    const f = findings[i];
    message += `### Finding ${i + 1}: ${f.findingRef ?? "N/A"} — ${f.title}\n`;
    message += `- **Severity:** ${f.severity}\n`;
    if (f.filePath) {
      message += `- **File:** ${f.filePath}${f.lineNumber ? ` (line ${f.lineNumber})` : ""}\n`;
    } else {
      message += `- **File:** (conceptual/architectural — no specific file)\n`;
    }
    message += `- **Original Issue:** ${f.description}\n`;
    if (f.suggestion) {
      message += `- **Suggested Fix:** ${f.suggestion}\n`;
    }
    if (f.codeSnippet) {
      message += `- **Original Code:**\n\`\`\`\n${f.codeSnippet}\n\`\`\`\n`;
    }
    message += `- **Finding ID:** ${f.id}\n\n`;
  }

  if (context) {
    message += `## Current Code Context\n${context}`;
  } else if (filePathsList.length > 0) {
    message += `## Files to Read\n\nPlease read the following files to verify the findings:\n`;
    for (const fp of filePathsList) {
      message += `- ${fp}\n`;
    }
  }

  if (neighborPaths.length > 0) {
    message += `\n## Possible fix locations\n\nThe fix may live at a call-site rather than the flagged file. The following related files are included above — review them before concluding STILL_PRESENT:\n`;
    for (const np of neighborPaths) {
      message += `- ${np}\n`;
    }
  }

  return message;
}

// --- Response parser ---

export function parseRescanResponse(content: string): RescanResult[] {
  let cleaned = content.trim();

  // Strip code fences if Claude wrapped the JSON
  const fenceMatch = cleaned.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  // If content has text before/after JSON (common with CLI conversational output),
  // extract the JSON object by finding the outermost { ... }
  if (!cleaned.startsWith("{")) {
    const jsonStart = cleaned.indexOf("{");
    const jsonEnd = cleaned.lastIndexOf("}");
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
      cleaned = cleaned.slice(jsonStart, jsonEnd + 1);
    }
  }

  const parsed = JSON.parse(cleaned);

  if (!parsed.results || !Array.isArray(parsed.results)) {
    throw new Error("Invalid rescan response: missing 'results' array");
  }

  const validVerdicts = new Set(["FIXED", "STILL_PRESENT", "PARTIALLY_FIXED"]);
  const validConfidence = new Set(["HIGH", "MEDIUM", "LOW"]);

  return parsed.results.map((r: Record<string, unknown>) => {
    const evidence = parseEvidence(r.evidence);
    let verdict: RescanResult["verdict"] = validVerdicts.has(r.verdict as string)
      ? (r.verdict as RescanResult["verdict"])
      : "STILL_PRESENT";
    let confidence: RescanResult["confidence"] = validConfidence.has(r.confidence as string)
      ? (r.confidence as RescanResult["confidence"])
      : "MEDIUM";
    let reasoning = String(r.reasoning ?? "");

    // Conservative bias: never claim a fix we cannot point to. A FIXED verdict
    // without cited evidence is downgraded to STILL_PRESENT.
    if (verdict === "FIXED" && !evidence) {
      verdict = "STILL_PRESENT";
      confidence = "LOW";
      reasoning = downgradeReasoning(reasoning, "no cited evidence");
    }

    return {
      findingId: String(r.findingId ?? ""),
      verdict,
      confidence,
      reasoning,
      evidence,
    };
  });
}

/**
 * Tolerant evidence parser: returns null for anything that isn't a usable
 * { file, quote } object so a malformed/partial blob never throws.
 */
function parseEvidence(raw: unknown): RescanEvidence | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const file = typeof e.file === "string" ? e.file : "";
  const quote = typeof e.quote === "string" ? e.quote : "";
  if (!file && !quote) return null;
  const line = typeof e.line === "number" ? e.line : undefined;
  return { file, quote, ...(line !== undefined ? { line } : {}) };
}

// --- FIXED verification ---

// A cited file over this size is not read: the citation counts as unverified.
const MAX_VERIFY_FILE_SIZE = 5_000_000;
const FILE_REMOVED_QUOTE = "file removed";
// Characters a single repository path does not hold: whitespace, the glob and
// anchor characters, the list separators, and the `:` of a line note. The
// parser cuts only the last `:N` of "src/db.ts:42:7" and stores "src/db.ts:42".
// A `[param]` route segment stays a single path. A real file name with a space
// ("src/My Module.ts") or a `:` is refused too: no rule tells it apart from a
// list ("Dockerfile and Makefile") or a line note, and a refusal only keeps the
// finding open.
const NOT_A_SINGLE_FILE = /[\s*?{}#,;:]/;
// A Windows drive path ("C:/work/src/db.ts"), absolute though posix reads it as relative.
const WINDOWS_DRIVE = /^[A-Za-z]:/;

// The downgrade reasons are stored and shown in the report. They never repeat
// the cited path: it is model text, and it can be absolute or hold a secret.
const NOT_A_REPO_FILE = "the cited path is not a file in the repository";
const OUTSIDE_REPO = "the cited path is outside the repository";

/** A cited file, read once: its whitespace-normalized text, or why it was not read. */
type CitedFile = { text: string } | { problem: string };
/**
 * A FIXED verdict before its cited file is read: decided already (`problem`,
 * null when it passes), or a quote to find in one repository file.
 */
type CitationCheck = { problem: string | null } | { relPath: string; quote: string };
/** The quotes to find in one cited file, and one repository path that names it. */
type CitedQuotes = { relPath: string; quotes: { index: number; quote: string }[] };

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * A model-cited path, checked as written: repository-relative (not absolute,
 * no drive letter), with no `..` segment, no backslash and no control
 * character. Returns it with `.` segments and repeated slashes folded, or
 * null. The checks run on the raw text: a trim or a folded `..` would check
 * another path than the one cited.
 */
function repoRelativePath(raw: string): string | null {
  if (
    !raw ||
    raw.includes("\\") ||
    hasControlCharacter(raw) ||
    posix.isAbsolute(raw) ||
    WINDOWS_DRIVE.test(raw)
  ) {
    return null;
  }
  if (raw.split("/").includes("..")) return null;
  const normalized = posix.normalize(raw);
  return normalized === "." ? null : normalized;
}

/**
 * Keeps a FIXED verdict only when the code it cites is in the repository; any
 * other FIXED becomes STILL_PRESENT with LOW confidence and the reason added to
 * `reasoning`. The model reads the audited repository's code, so a comment
 * there can steer it to a bare claim. A FIXED verdict passes when:
 * - the quote, with whitespace normalized, is not empty and appears in the cited
 *   file, read realpath-contained in the repository through a handle that the
 *   kernel ties to that path (Linux and macOS; elsewhere no quote passes); or
 * - the quote is "file removed", the cited path is the finding's own file, the
 *   path stays inside the repository, and nothing exists at it.
 * Each cited file is read once, whatever the number of verdicts that cite it
 * and whatever path names it (a link in the repository is the same file): all
 * its quotes are checked, and its text is dropped before the next file is
 * read. Other verdicts and failed checks pass through unchanged. It throws only
 * the abort reason of `signal`, checked between verdicts, before each file
 * read and before it returns.
 */
export async function verifyFixedVerdicts(
  results: RescanResult[],
  findings: FindingForRescan[],
  repoPath: string,
  signal?: AbortSignal
): Promise<RescanResult[]> {
  const findingsById = new Map(findings.map((finding) => [finding.id, finding]));
  const verified = [...results];
  // Keyed by the cited file's realpath, so two paths to one file share one read.
  const quotesByFile = new Map<string, CitedQuotes>();

  for (const [index, result] of results.entries()) {
    signal?.throwIfAborted();
    if (result.verdict !== "FIXED" || result.failed) continue;
    const check = await citationCheck(result, findingsById.get(result.findingId), repoPath);
    if ("problem" in check) {
      if (check.problem !== null) verified[index] = downgraded(result, check.problem);
      continue;
    }
    const target = await locateCitedFile(repoPath, check.relPath);
    if (target === null) {
      verified[index] = downgraded(result, NOT_A_REPO_FILE);
      continue;
    }
    const group = quotesByFile.get(target);
    if (group) group.quotes.push({ index, quote: check.quote });
    else quotesByFile.set(target, { relPath: check.relPath, quotes: [{ index, quote: check.quote }] });
  }

  // One cited file at a time: only the per-verdict outcome outlives the loop.
  for (const [target, { relPath, quotes }] of quotesByFile) {
    const cited = await readCitedFile(target, relPath, signal);
    for (const { index, quote } of quotes) {
      const problem =
        "problem" in cited
          ? cited.problem
          : cited.text.includes(quote)
            ? null
            : "the cited quote was not found in the cited file";
      if (problem !== null) verified[index] = downgraded(results[index], problem);
    }
  }
  // A cancel during the last read or the last "file removed" check still wins.
  signal?.throwIfAborted();
  return verified;
}

/** A FIXED verdict that its citation does not prove, as STILL_PRESENT. */
const MAX_REASONING = 300;

function downgradeReasoning(reasoning: string, reason: string): string {
  const note = `(downgraded: ${reason})`;
  const excerpt = redactThenCap(reasoning, MAX_REASONING - note.length - 1).trimEnd();
  return excerpt ? `${excerpt} ${note}` : note;
}

function downgraded(result: RescanResult, reason: string): RescanResult {
  log.warn("[Rescan] FIXED verdict not verified; downgraded to STILL_PRESENT", {
    findingId: result.findingId,
    reason,
  });
  return {
    ...result,
    verdict: "STILL_PRESENT",
    confidence: "LOW",
    reasoning: downgradeReasoning(result.reasoning, reason),
  };
}

/** What a FIXED verdict's citation needs: a decision now, or a quote to find in one file. */
async function citationCheck(
  result: RescanResult,
  finding: FindingForRescan | undefined,
  repoPath: string
): Promise<CitationCheck> {
  const evidence = result.evidence;
  if (!evidence) return { problem: "no cited evidence" };
  const quote = normalizeWhitespace(evidence.quote);
  if (!quote) return { problem: "the cited quote is empty" };
  if (quote.toLowerCase() === FILE_REMOVED_QUOTE) {
    return { problem: await removedFileProblem(evidence.file, finding, repoPath) };
  }
  const relPath = repoRelativePath(evidence.file);
  if (relPath === null) return { problem: NOT_A_REPO_FILE };
  return { relPath, quote };
}

/**
 * Returns the real path of a citation inside the repository or null otherwise.
 * Uses the same resolver as every other read of a path supplied by a model.
 */
async function locateCitedFile(repoPath: string, relPath: string): Promise<string | null> {
  const located = await resolveContainedPath(repoPath, relPath);
  if (located.ok) return located.realPath;
  log.warn("[Rescan] A cited path does not resolve inside the repository", {
    filePath: relPath,
    reason: located.reason,
  });
  return null;
}

// macOS (<sys/fcntl.h>): the open fails on a link at any step of the path, the
// last one included. Node does not export it; every macOS release that Node 24
// runs on has it. With O_NOFOLLOW as well, the open fails with EINVAL.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

/**
 * Reads a cited file through one handle, and only when the handle is tied to
 * `target`, the realpath-checked path. A checkout can swap a file or a
 * directory for a link between the check and the read, and the read would then
 * leave the repository. A path lookup after the open can see a directory that
 * was swapped back, so the tie comes from the kernel:
 * - macOS: the open refuses a link at every step of `target`, a realpath;
 * - Linux: /proc names the file the handle holds, and it must be `target`;
 * - elsewhere: nothing ties the handle to the path, and no quote is checked.
 */
async function readCitedFile(
  target: string,
  relPath: string,
  signal: AbortSignal | undefined
): Promise<CitedFile> {
  signal?.throwIfAborted();
  // One read of the platform: the open flags and the tie check must agree.
  const openRefusesLinks = process.platform === "darwin";
  let handle: FileHandle | undefined;
  try {
    // O_NOFOLLOW: a final link is not followed. O_NONBLOCK: a FIFO opens at
    // once, without a writer, and the regular-file check below refuses it.
    // Both flags are absent on Windows.
    const noFollow = openRefusesLinks ? DARWIN_O_NOFOLLOW_ANY : (fsConstants.O_NOFOLLOW ?? 0);
    handle = await open(target, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) return { problem: NOT_A_REPO_FILE };
    if (info.size > MAX_VERIFY_FILE_SIZE) return { problem: "the cited file is too large to check" };
    const tied = openRefusesLinks || (await procNamesFile(handle, target));
    if (tied === null) {
      log.warn("[Rescan] This system cannot tie a cited file read to its path", { filePath: relPath });
      return { problem: "the cited file cannot be checked safely on this system" };
    }
    if (!tied) {
      log.warn("[Rescan] A cited file changed during the check", { filePath: relPath });
      return { problem: "the cited file changed during the check" };
    }
    // Reads at most the size checked above, even if the file grows meanwhile.
    const bytes = Buffer.alloc(info.size);
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { text: normalizeWhitespace(bytes.subarray(0, filled).toString("utf-8")) };
  } catch (err) {
    log.warn("[Rescan] Could not read a cited file", { filePath: relPath, code: errorCode(err) });
    return { problem: "the cited file could not be read" };
  } finally {
    await handle?.close().catch((err: unknown) => {
      log.warn("[Rescan] Could not close a cited file", { filePath: relPath, code: errorCode(err) });
    });
  }
}

/** Whether /proc names `target` as the file an open handle holds; null without /proc. */
async function procNamesFile(handle: FileHandle, target: string): Promise<boolean | null> {
  try {
    return (await readlink(`/proc/self/fd/${handle.fd}`)) === target;
  } catch (err) {
    // ENOENT: no /proc on this system. Any other error is a failed read.
    if (errorCode(err) !== "ENOENT") throw err;
    return null;
  }
}

/**
 * "file removed" proves a fix only for the finding's own file, at a path that
 * stays inside the repository, where nothing exists. Both paths are checked as
 * written, before they are compared. The file is gone, so the path cannot be
 * realpath-contained: the check is lexical (no `..`, not absolute), then the
 * nearest entry that exists must resolve inside the repository, so a directory
 * link that leaves it proves nothing. An access error proves nothing either.
 * A refresh can replace the checkout during the check: it renames the old copy
 * away, then the new one in. So the path is looked at twice, around the
 * ancestor check, and the repository directory must be the same one before
 * and after.
 */
async function removedFileProblem(
  file: string,
  finding: FindingForRescan | undefined,
  repoPath: string
): Promise<string | null> {
  // A finding's path can be a pattern, a list or a path with a line note
  // ("src/**/route.ts", "a.ts and b.ts", "a.ts L42"). It names no single file,
  // so nothing at that path proves nothing.
  if (NOT_A_SINGLE_FILE.test(file)) return "the cited path is not a single file path";
  const cited = repoRelativePath(file);
  if (cited === null) return OUTSIDE_REPO;
  const own = finding?.filePath ? repoRelativePath(finding.filePath) : null;
  if (own === null || cited !== own) return "the cited path is not the file of the finding";
  const segments = cited.split("/");

  const couldNotConfirm = (err: unknown) => {
    log.warn("[Rescan] Could not confirm a removed file", { filePath: cited, code: errorCode(err) });
    return "could not confirm that the finding's file was removed";
  };
  const root = resolve(repoPath);
  const entry = join(root, cited);
  // null when nothing is at the path. lstat: a dangling link is an entry.
  const entryProblem = async (): Promise<string | null> => {
    try {
      await lstat(entry);
      return "the finding's file still exists";
    } catch (err) {
      return errorCode(err) === "ENOENT" ? null : couldNotConfirm(err);
    }
  };
  let rootBefore: Stats;
  try {
    rootBefore = await stat(root);
  } catch (err) {
    return couldNotConfirm(err);
  }
  const firstLook = await entryProblem();
  if (firstLook !== null) return firstLook;

  // The nearest ancestor that exists, from the parent up to the repository root.
  let ancestor: string | null = null;
  for (let depth = segments.length - 1; depth >= 0; depth--) {
    const candidate = join(root, ...segments.slice(0, depth));
    try {
      await lstat(candidate);
      ancestor = candidate;
      break;
    } catch (err) {
      if (errorCode(err) !== "ENOENT") return couldNotConfirm(err);
    }
  }
  if (ancestor === null) return couldNotConfirm(undefined);
  try {
    const [resolvedRoot, resolvedAncestor] = await Promise.all([
      realpath(root),
      realpath(ancestor),
    ]);
    if (!isWithinRoot(resolvedAncestor, resolvedRoot)) return OUTSIDE_REPO;
  } catch (err) {
    return couldNotConfirm(err);
  }

  const secondLook = await entryProblem();
  if (secondLook !== null) return secondLook;
  try {
    const rootAfter = await stat(root);
    if (rootAfter.dev !== rootBefore.dev || rootAfter.ino !== rootBefore.ino) {
      return couldNotConfirm(undefined);
    }
  } catch (err) {
    return couldNotConfirm(err);
  }
  return null;
}

/** Masks secrets in the model text of a result: it is stored and shown as written. */
function redactResultText(result: RescanResult): RescanResult {
  // Failures already carry a public explanation and no model evidence.
  if (result.failed) return result;
  const redact = (text: string) => redactSecrets(text).value ?? text;
  return {
    ...result,
    reasoning: redactThenCap(result.reasoning, MAX_REASONING),
    evidence: result.evidence
      ? { ...result.evidence, file: redact(result.evidence.file), quote: redact(result.evidence.quote) }
      : result.evidence,
  };
}

// --- Main rescan function ---

// Pre-flight budget estimate only; telemetry uses real token usage. The
// input estimate is content-aware (added to chars/4 over the assembled batch
// context) because rescan inlines file contents — a flat constant would let fat
// batches slip the cap. Output is a flat per-finding constant.
const BASE_PROMPT_TOKENS = 2_000;
const RESCAN_OUTPUT_TOKENS_PER_FINDING = 60;

export async function rescanFindings(
  findings: FindingForRescan[],
  repoPath: string,
  opts?: RescanOptions
): Promise<RescanRunResult> {
  if (findings.length === 0) {
    return { results: [], droppedDueToBudget: 0, droppedDueToCallCap: 0, costUsd: "0" };
  }

  const engine = opts?.engine ?? (await resolveAuditBackend()).engine;
  const useLocalCli = isCliEngine(engine);

  // Runtime cost ceiling: only managed-key API calls draw down the cap.
  // CLI ($0) and BYOK-API (user's key, recorded as $0 platform spend) bypass it
  // entirely — the same key-source signal the usage row uses for
  // costUsdOverride below. A $0 run must never trip the managed budget.
  const budgetLimit = opts?.budgetUsd ?? validateEnv().AUDIT_RECONCILE_RESCAN_BUDGET_USD;
  const budget = new ReviewerBudget(budgetLimit);
  const managedSpend = !useLocalCli && opts?.keyConfig?.keySource !== "byok";
  let droppedDueToBudget = 0;
  // The call cap bounds every engine and key source, CLI and BYOK included.
  const maxCalls = validateEnv().AUDIT_RECONCILE_RESCAN_MAX_CALLS;
  const callCap = new CallCap(maxCalls);
  let droppedDueToCallCap = 0;
  let totalCostDecimal = new Prisma.Decimal(0);

  log.info("[Rescan] Starting verification", {
    findingCount: findings.length,
    engine,
    repoPath,
  });

  // Group by file before batching so co-located findings share a batch and each
  // batch's unique file set is minimal. Stable sort (nulls last) — verdicts
  // are keyed by findingId, so reordering never changes the result mapping.
  const ordered = [...findings].sort((a, b) => {
    const fa = a.filePath ?? "￿";
    const fb = b.filePath ?? "￿";
    return fa < fb ? -1 : fa > fb ? 1 : 0;
  });

  // Split into batches if needed
  const batches: FindingForRescan[][] = [];
  for (let i = 0; i < ordered.length; i += RESCAN_BATCH_SIZE) {
    batches.push(ordered.slice(i, i + RESCAN_BATCH_SIZE));
  }

  // Per-run file-content cache: a file referenced across N batches is read
  // + rendered once, not once per batch. Local to this invocation (not Redis) —
  // repo contents are stable for one reconcile and must not leak into a later run
  // on changed code. Only the non-CLI/API path inlines files, so the cache (and
  // the repo-root realpath it guards against) is resolved lazily on first use —
  // a conceptual-only run never touches the filesystem.
  const fileBlockCache = new Map<string, string>();
  let resolvedRoot: string | null = null;

  const allResults: RescanResult[] = [];

  for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
    opts?.signal?.throwIfAborted();
    const batch = batches[batchIdx];

    // Collect unique file paths from this batch
    const filePaths = [
      ...new Set(
        batch
          .map((f) => f.filePath)
          .filter((fp): fp is string => fp !== null)
      ),
    ];

    // Cross-file context is reserved for the cheap, single-finding re-check
    // (the per-finding button). Bulk / reconcile / CLI stay single-file to keep
    // cost bounded — the CLI path already reads files agentically.
    let neighborPaths: string[] = [];
    if (findings.length === 1 && !useLocalCli && filePaths.length > 0) {
      neighborPaths = await resolveNeighborFiles(repoPath, opts?.graphDbPath ?? null, batch[0]);
    }
    const allPaths = [...filePaths, ...neighborPaths];

    let context: string | null = null;
    if (!useLocalCli && allPaths.length > 0) {
      if (resolvedRoot === null) resolvedRoot = await realpath(repoPath);
      context = await buildBatchContextCached(resolvedRoot, repoPath, allPaths, fileBlockCache);
    }

    const userMessage = buildUserMessage(batch, context, allPaths, neighborPaths);

    // Budget gate: managed-key calls only. Estimate this batch's cost from
    // the assembled message (content-aware, since rescan inlines files) and claim
    // it pre-flight. Once a batch is over budget every later batch is too, so we
    // break — the un-sent findings stay absent from `allResults`, which reconcile
    // degrades to STILL_PRESENT (conservative; never a false FIXED).
    if (managedSpend && budgetLimit > 0) {
      const inputEst = BASE_PROMPT_TOKENS + Math.ceil(userMessage.length / 4);
      const outputEst = RESCAN_OUTPUT_TOKENS_PER_FINDING * batch.length;
      const estimate = estimateCost(getQualityModel(), inputEst, outputEst);
      if (!budget.claim(estimate)) {
        const remaining = batches
          .slice(batchIdx)
          .reduce((sum, b) => sum + b.length, 0);
        droppedDueToBudget += remaining;
        log.warn("[Rescan] Budget exhausted; stopping rescan", {
          batchIdx,
          droppedDueToBudget,
          budgetUsd: budgetLimit,
        });
        break;
      }
    }

    // At the call cap the rescan stops the same way as on an exhausted budget:
    // the un-sent findings get no verdict and degrade to STILL_PRESENT.
    if (!callCap.claim()) {
      const remaining = batches
        .slice(batchIdx)
        .reduce((sum, b) => sum + b.length, 0);
      droppedDueToCallCap += remaining;
      log.warn("[Rescan] Call cap reached; stopping rescan", {
        batchIdx,
        droppedDueToCallCap,
        maxCalls,
      });
      break;
    }

    // Outside the try: its catch turns a failure into verdicts.
    opts?.signal?.throwIfAborted();
    log.info("[Rescan] Sending batch to Claude", {
      batch: batchIdx + 1,
      totalBatches: batches.length,
      findingsInBatch: batch.length,
      fileCount: filePaths.length,
    });

    let batchResults: RescanResult[];
    try {
      const { response, viaCli } = await sendQualityPrompt(
        RESCAN_SYSTEM_PROMPT,
        userMessage,
        {
          apiModel: getQualityModel(),
          model: opts?.model,
          engine,
          repoPath,
          apiTimeoutMs: 90_000,
          cliTimeoutMs: 180_000,
          cliMaxTurns: 5,
          // On the CLI path the prompt inlines no file: the model reads the
          // code with these tools.
          cliTools: ["Read", "Grep", "Glob"],
          keySource: opts?.keyConfig?.keySource,
          apiKey: opts?.keyConfig?.apiKey,
          ...(opts?.signal ? { signal: opts.signal } : {}),
        }
      );

      // An OpenRouter run is platform-billed but priced off the
      // dynamic OpenRouter table, not `MODEL_PRICING` (mirrors match-semantic).
      // The batch is already paid, so the price never throws: a model with no
      // OpenRouter price gets the conservative price, flagged on the usage row,
      // and the verdicts are still used. Computed once and reused for both the
      // recordUsage override and the telemetry total.
      const openRouterPrice =
        engine === "openrouter" && managedSpend && !viaCli
          ? await priceOpenRouterCall(
              response.model || opts?.model || getQualityModel(),
              response.inputTokens,
              response.outputTokens
            )
          : null;

      if (opts?.usage?.userId) {
        // CLI engines report real tokens but cost nothing on the platform cap;
        // record them with costUsdOverride: 0 so the row still feeds
        // history_tokens (same rule as phase-detect and match-semantic).
        await recordUsage({
          userId: opts.usage.userId,
          projectId: opts.usage.projectId,
          auditRunId: opts.usage.auditRunId,
          model: response.model,
          kind: "RECONCILE_RESCAN",
          inputTokens: response.inputTokens,
          outputTokens: response.outputTokens,
          cacheReadTokens: response.cacheReadInputTokens,
          cacheCreationTokens: response.cacheCreationInputTokens,
          // CLI and BYOK both cost the platform nothing: record $0 so the
          // platform-spend cap (SUM(costUsd)) isn't charged for user-paid calls.
          // OpenRouter is platform-billed → record its dynamic cost; only a
          // model with no OpenRouter price gets the conservative price, and the
          // row says so with `pricingFallback`.
          costUsdOverride:
            viaCli || opts?.keyConfig?.keySource === "byok"
              ? 0
              : openRouterPrice?.costUsd,
          metadata: {
            trigger: opts.usage.trigger,
            batch: batchIdx,
            findingCount: batch.length,
            ...(openRouterPrice?.pricingFallback ? { pricingFallback: true } : {}),
          },
        });
      }

      // Track the notional cost (over real tokens, NOT the actual billed amount)
      // for telemetry only — estimate gates the budget, this reports it (same
      // contract as MATCH; never reconciled back in). CLI / BYOK contribute $0,
      // consistent with the costUsdOverride above. OpenRouter uses its dynamic
      // price; everything else uses the Anthropic estimate table.
      if (managedSpend && !viaCli) {
        totalCostDecimal = totalCostDecimal.plus(
          openRouterPrice?.costUsd ??
            estimateCost(
              response.model || getQualityModel(),
              response.inputTokens,
              response.outputTokens,
              response.cacheReadInputTokens ?? 0,
              response.cacheCreationInputTokens ?? 0
            )
        );
      }

      batchResults = parseRescanResponse(response.content);

      log.info("[Rescan] Batch completed", {
        batch: batchIdx + 1,
        resultsCount: batchResults.length,
        durationMs: response.durationMs,
        tokensUsed: response.tokensUsed,
      });
    } catch (err) {
      // A canceled call is not a failed check.
      opts?.signal?.throwIfAborted();
      // A single batch failing to produce a parseable verdict (malformed LLM
      // output, timeout, CLI error) must NOT abort the whole comparative
      // reconcile. Default this batch's findings to STILL_PRESENT — conservative,
      // we never claim a fix we could not verify — mark them `failed`, log it, and
      // keep going.
      const reasoning = publicFailureText(err, {
        phase: "recheck", runId: opts?.usage?.auditRunId, projectId: opts?.usage?.projectId,
      });
      log.warn("[Rescan] Batch failed; defaulting findings to STILL_PRESENT", {
        batch: batchIdx + 1,
        totalBatches: batches.length,
        findingsInBatch: batch.length,
        error: reasoning,
      });
      batchResults = batch.map((f) => ({
        findingId: f.id,
        verdict: "STILL_PRESENT" as const,
        confidence: "LOW" as const,
        reasoning,
        evidence: null,
        failed: true,
      }));
    }

    allResults.push(...batchResults);
  }

  // A FIXED verdict stands only on code the repository holds.
  const verifiedResults = await verifyFixedVerdicts(allResults, findings, repoPath, opts?.signal);
  const results = verifiedResults.map(redactResultText);

  log.info("[Rescan] Verification complete", {
    totalFindings: findings.length,
    totalResults: results.length,
    droppedDueToBudget,
    droppedDueToCallCap,
    costUsd: totalCostDecimal.toString(),
    fixed: results.filter((r) => r.verdict === "FIXED").length,
    stillPresent: results.filter((r) => r.verdict === "STILL_PRESENT").length,
    partiallyFixed: results.filter((r) => r.verdict === "PARTIALLY_FIXED").length,
    failed: results.filter((r) => r.failed).length,
  });

  return {
    results,
    droppedDueToBudget,
    droppedDueToCallCap,
    costUsd: totalCostDecimal.toString(),
  };
}

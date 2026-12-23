/**
 * ONE Opengrep invocation per run, with the rules of every active COMPILED /
 * PARTIAL item of the approved version.
 *
 * The rules file is assembled from the items' `ruleYaml` (COMPILED through
 * `parseRulePair`; PARTIAL keeps only its inventory rule). An
 * item whose rules no longer parse is left out of the scan and reported as
 * ENGINE_ERROR on its own — it never breaks the other items' scan.
 *
 * The report is cached in Redis under `audit:checklist-scan:{auditRunId}`
 * (24 h), valid only for the same `codeRef`, like the static-analyzer report
 * in runner.ts: a watchdog `continueRun` does not rescan unchanged code.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { normalizePath } from "@/lib/audit/lineage/key";
import { redactThenCap } from "@/lib/audit/secret-redaction";
import { runOpengrepScan, type OpengrepMatch, type OpengrepScanOutput } from "@/lib/checklist/opengrep/run";
import { resolveInsideReal, UnsafePathError } from "@/lib/checklist/compile/trial-copy";
import { log } from "@/lib/logger";
import { getRedisConnection } from "@/lib/queue/client";

import { computeElementKey, symbolFromMetavars } from "../element-key";
import { parseRulePair } from "../compile/rule-schema";
import { isUnreadIssue, type FileIssue, type ResolvedMatch } from "./evaluate-compiled";

export const CHECKLIST_SCAN_CACHE_KEY_PREFIX = "audit:checklist-scan:";
export const CHECKLIST_SCAN_CACHE_TTL_SECONDS = 60 * 60 * 24;
/** Above this the report is not cached; a continue rescans instead. */
export const CHECKLIST_SCAN_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** A snippet in the evidence (same cap as STATIC_ANALYZER_EVIDENCE_MAX_CHARS). */
export const SNIPPET_MAX_CHARS = 8_000;

export function checklistScanCacheKey(auditRunId: string): string {
  return `${CHECKLIST_SCAN_CACHE_KEY_PREFIX}${auditRunId}`;
}

export type ScanItem = {
  id: string;
  checkKey: string;
  class: "COMPILED" | "PARTIAL" | "JUDGED";
  ruleYaml: string | null;
  inventoryRuleId: string | null;
  violationRuleId: string | null;
};

export type ItemRules =
  | { ok: true; rules: unknown[]; languages: string[] }
  | { ok: false; reason: string };

/** The Opengrep rules one item contributes to the run's scan. */
export function extractItemRules(item: ScanItem): ItemRules {
  if (!item.ruleYaml) return { ok: false, reason: `${item.class} check ${item.checkKey} has no rule` };

  if (item.class === "COMPILED") {
    const parsed = parseRulePair(item.ruleYaml);
    if (!parsed.ok) return { ok: false, reason: `rule pair rejected: ${parsed.reason}` };
    if (parsed.inventoryRuleId !== item.inventoryRuleId || parsed.violationRuleId !== item.violationRuleId) {
      return {
        ok: false,
        reason: `rule ids ${parsed.inventoryRuleId} / ${parsed.violationRuleId} do not match the item's ${item.inventoryRuleId} / ${item.violationRuleId}`,
      };
    }
    const rules = readRules(item.ruleYaml);
    return { ok: true, rules, languages: parsed.languages };
  }

  // PARTIAL: only the inventory rule survived compilation (compile.ts `inventoryOnly`).
  const rules = readRules(item.ruleYaml).filter(
    (rule) => isMapping(rule) && rule.id === item.inventoryRuleId
  );
  if (rules.length !== 1) {
    return { ok: false, reason: `PARTIAL check ${item.checkKey} has no inventory rule ${item.inventoryRuleId}` };
  }
  const languages = (rules[0] as { languages?: unknown }).languages;
  return {
    ok: true,
    rules,
    languages: Array.isArray(languages) ? languages.filter((l): l is string => typeof l === "string") : [],
  };
}

export type ScanPlan = {
  rulesYaml: string;
  languages: string[];
  /** Item id → why it could not join the scan. */
  excluded: Map<string, string>;
  /** Item ids whose rules are in the scan. */
  included: Set<string>;
};

export function buildScanPlan(items: ScanItem[]): ScanPlan {
  const rules: unknown[] = [];
  const languages = new Set<string>();
  const excluded = new Map<string, string>();
  const included = new Set<string>();
  for (const item of items) {
    if (item.class === "JUDGED") continue;
    let extracted: ItemRules;
    try {
      extracted = extractItemRules(item);
    } catch (error) {
      // YAML that no longer loads at all: the item alone is ENGINE_ERROR.
      extracted = { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    if (!extracted.ok) {
      excluded.set(item.id, extracted.reason);
      continue;
    }
    rules.push(...extracted.rules);
    extracted.languages.forEach((language) => languages.add(language));
    included.add(item.id);
  }
  return {
    rulesYaml: rules.length > 0 ? stringifyYaml({ rules }) : "",
    languages: [...languages].sort(),
    excluded,
    included,
  };
}

/** Runs the plan's rules once over the repo, reusing the cached report for the same codeRef. */
export async function runChecklistScan(input: {
  auditRunId: string;
  repoPath: string;
  codeRef: string;
  rulesYaml: string;
  signal?: AbortSignal;
}): Promise<{ output: OpengrepScanOutput; fromCache: boolean }> {
  const cached = await readCachedScan(input.auditRunId, input.codeRef);
  if (cached) {
    log.info("[ChecklistRun] reusing cached scan", { auditRunId: input.auditRunId, codeRef: input.codeRef });
    return { output: cached, fromCache: true };
  }

  const rulesDir = await fs.mkdtemp(path.join(os.tmpdir(), "vibeaudit-checklist-run-"));
  try {
    const rulesPath = path.join(rulesDir, "rules.yaml");
    await fs.writeFile(rulesPath, input.rulesYaml, "utf8");
    const output = await runOpengrepScan({ cwd: input.repoPath, rulesPath, signal: input.signal });
    await writeCachedScan(input.auditRunId, input.codeRef, output);
    return { output, fromCache: false };
  } finally {
    await fs.rm(rulesDir, { recursive: true, force: true });
  }
}

async function readCachedScan(auditRunId: string, codeRef: string): Promise<OpengrepScanOutput | null> {
  const raw = await getRedisConnection().get(checklistScanCacheKey(auditRunId));
  if (!raw) return null;
  let parsed: { codeRef?: unknown; output?: OpengrepScanOutput };
  try {
    parsed = JSON.parse(raw) as { codeRef?: unknown; output?: OpengrepScanOutput };
  } catch (error) {
    // A corrupt entry is a cache miss: the scan runs again and overwrites it.
    log.warn("[ChecklistRun] cached scan unreadable, rescanning", {
      auditRunId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  return parsed.codeRef === codeRef && parsed.output ? parsed.output : null;
}

async function writeCachedScan(auditRunId: string, codeRef: string, output: OpengrepScanOutput): Promise<void> {
  const payload = JSON.stringify({ codeRef, output });
  if (Buffer.byteLength(payload, "utf8") > CHECKLIST_SCAN_CACHE_MAX_BYTES) return;
  await getRedisConnection().set(checklistScanCacheKey(auditRunId), payload, "EX", CHECKLIST_SCAN_CACHE_TTL_SECONDS);
}

/**
 * Matches → elements: key (symbol from `$FUNC` / `$NAME`, else the first line
 * read from the file, never the line number) and the matched lines as snippet.
 */
export class RepoLines {
  private readonly cache = new Map<string, Promise<string[]>>();

  constructor(private readonly root: string) {}

  lines(file: string): Promise<string[]> {
    let cached = this.cache.get(file);
    if (!cached) {
      cached = resolveInsideReal(this.root, file)
        .then((target) => fs.readFile(target, "utf8"))
        .then((text) => text.split(/\r?\n/));
      this.cache.set(file, cached);
    }
    return cached;
  }

  /**
   * "" when the file now leads out of the repo: the element keeps no anchor,
   * and the judge reads no content for it, so that element alone is skipped.
   */
  async firstLine(file: string): Promise<string> {
    try {
      return (await this.lines(file))[0] ?? "";
    } catch (error) {
      if (!(error instanceof UnsafePathError)) throw error;
      log.warn("[ChecklistRun] element in a file outside the repo; no first line", { file });
      return "";
    }
  }

  async slice(file: string, startLine: number, endLine: number): Promise<string> {
    return redactThenCap((await this.lines(file)).slice(startLine - 1, endLine).join("\n"), SNIPPET_MAX_CHARS);
  }
}

/**
 * A match in a file that no longer resolves inside the repo (a link out since
 * the scan) is not read: it keeps no first line and no snippet, and its file
 * goes into `fileIssues` as `not_scanned` (over a PARSE_ERROR or TIMEOUT the
 * scan reported), so its check reads FILE_SKIPPED.
 * The run goes on.
 */
export async function resolveMatches(
  matches: OpengrepMatch[],
  lines: RepoLines,
  fileIssues: Map<string, FileIssue>
): Promise<ResolvedMatch[]> {
  const resolved: ResolvedMatch[] = [];
  for (const match of matches) {
    const file = normalizePath(match.path);
    const read = await readMatch(lines, file, match);
    if (read === null && !isUnreadIssue(fileIssues.get(file))) {
      log.warn("[ChecklistRun] match in a file outside the repo; file skipped", { file });
      fileIssues.set(file, "not_scanned");
    }
    resolved.push({
      path: file,
      startLine: match.startLine,
      endLine: match.endLine,
      elementKey: computeElementKey({
        filePath: file,
        symbol: symbolFromMetavars(match.metavars),
        firstLine: read?.firstLine ?? "",
      }),
      snippet: read?.snippet ?? "",
    });
  }
  return resolved;
}

/** The match's first line and snippet; null when the file leads out of the repo. */
async function readMatch(
  lines: RepoLines,
  file: string,
  match: OpengrepMatch
): Promise<{ firstLine: string; snippet: string } | null> {
  try {
    const fileLines = await lines.lines(file);
    return {
      firstLine: fileLines[match.startLine - 1] ?? "",
      snippet: await lines.slice(file, match.startLine, match.endLine),
    };
  } catch (error) {
    if (error instanceof UnsafePathError) return null;
    throw error;
  }
}

function readRules(ruleYaml: string): unknown[] {
  const doc = parseYaml(ruleYaml, { maxAliasCount: 50 }) as { rules?: unknown } | null;
  if (!doc || !Array.isArray(doc.rules)) throw new Error("rule YAML has no `rules:` list");
  return doc.rules;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

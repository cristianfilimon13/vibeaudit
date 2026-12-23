/**
 * The scan manifest — what the scan was
 * expected to see, what it saw, and what it silently did not.
 *
 * The expected set is OUR walker (`listRepoFiles`), filtered on the languages
 * of the rules that ran. Opengrep's `paths.scanned` is reconciled against it:
 * a missing file becomes `skipped` (`over_max_bytes` when it is above the
 * scan's `--max-target-bytes`, `not_scanned` otherwise). Opengrep's own
 * `paths.skipped` is never trusted (not stable between versions). `errors[]`
 * mark files as PARSE_ERROR / TIMEOUT. `nosemgrep` / `nosem` markers in the
 * expected set are listed: the scan ignores them (`--disable-nosem`), the
 * report shows them. An expected file that does not resolve inside the repo
 * (gone since the walk, or a symlink that leads out) is never read: it is
 * skipped as `not_scanned`, whatever the scan reported for it, so a check over
 * it reads FILE_SKIPPED. `filesExpected` counts only the files the scan can
 * read.
 */
import { promises as fs } from "node:fs";

import { normalizePath } from "@/lib/audit/lineage/key";
import { resolveContainedPath } from "@/lib/audit/tools/contained-path";
import type { OpengrepReportedError } from "@/lib/checklist/opengrep/run";
import type { ScanManifest } from "@/lib/checklist/types";
import { log } from "@/lib/logger";

import type { FileIssue } from "./evaluate-compiled";

/** Bump when the expected-set selection below changes. */
export const MANIFEST_SELECTOR_VERSION = "walker-v1";
/** Mirrors the scan's `--max-target-bytes` (src/lib/checklist/opengrep/run.ts). */
export const SCAN_MAX_TARGET_BYTES = 5_000_000;
/** Plenty for a report section; a repo full of markers is a finding in itself. */
export const SUPPRESSION_MARKERS_CAP = 200;
/** Keeps the manifest row small on huge repos; the per-file map stays complete. */
export const MANIFEST_SKIPPED_CAP = 1_000;

export type SuppressionMarker = { path: string; line: number; marker: string };

/** Opengrep language ids → file extensions. `null` = every file (generic / regex). */
const LANGUAGE_EXTENSIONS: Record<string, readonly string[] | null> = {
  typescript: [".ts", ".tsx", ".mts", ".cts"],
  ts: [".ts", ".tsx", ".mts", ".cts"],
  tsx: [".tsx"],
  javascript: [".js", ".jsx", ".mjs", ".cjs"],
  js: [".js", ".jsx", ".mjs", ".cjs"],
  python: [".py", ".pyi"],
  py: [".py", ".pyi"],
  go: [".go"],
  golang: [".go"],
  java: [".java"],
  kotlin: [".kt", ".kts"],
  kt: [".kt", ".kts"],
  ruby: [".rb"],
  rb: [".rb"],
  php: [".php"],
  rust: [".rs"],
  rs: [".rs"],
  csharp: [".cs"],
  "c#": [".cs"],
  c: [".c", ".h"],
  cpp: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".h"],
  "c++": [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".h"],
  scala: [".scala"],
  swift: [".swift"],
  bash: [".sh", ".bash"],
  sh: [".sh", ".bash"],
  yaml: [".yaml", ".yml"],
  json: [".json"],
  html: [".html", ".htm"],
  dockerfile: ["Dockerfile"],
  terraform: [".tf"],
  hcl: [".tf", ".hcl"],
  sql: [".sql"],
  generic: null,
  regex: null,
  none: null,
};

/** The walker files a scan with rules in `languages` is expected to read. */
export function filterFilesByLanguages(files: string[], languages: string[]): string[] {
  if (languages.length === 0) return [];
  const suffixes: string[] = [];
  for (const language of languages) {
    const known = LANGUAGE_EXTENSIONS[language.toLowerCase()];
    // An unknown or generic language could target any file: expect them all.
    if (known === undefined || known === null) return files.map(normalizePath).sort(compareText);
    suffixes.push(...known);
  }
  return files
    .map(normalizePath)
    .filter((file) => suffixes.some((suffix) => file.endsWith(suffix)))
    .sort(compareText);
}

/** Opengrep error type → the file-level reason a check cannot use that file. */
export function classifyScanError(type: string): "TIMEOUT" | "PARSE_ERROR" {
  return /timeout|out ?of ?memory/i.test(type) ? "TIMEOUT" : "PARSE_ERROR";
}

export type ManifestInput = {
  repoPath: string;
  /** The walker's files (`listRepoFiles`). */
  files: string[];
  /** Languages of the rules that ran. Empty when no rule ran. */
  languages: string[];
  scannedPaths: string[];
  errors: Array<Pick<OpengrepReportedError, "path" | "ruleId" | "type">>;
};

export type ManifestResult = {
  manifest: ScanManifest;
  /** Every expected file the scan did not fully read, with the reason. */
  fileIssues: Map<string, FileIssue>;
  suppressionMarkers: SuppressionMarker[];
};

export async function buildScanManifest(input: ManifestInput): Promise<ManifestResult> {
  const { expected, refused } = await resolveExpectedFiles(
    input.repoPath,
    filterFilesByLanguages(input.files, input.languages)
  );
  const scanned = new Set(input.scannedPaths.map(normalizePath));
  const fileIssues = new Map<string, FileIssue>();
  const skipped: ScanManifest["skipped"] = [];

  for (const { file, size } of expected) {
    if (scanned.has(file)) continue;
    const reason = size > SCAN_MAX_TARGET_BYTES ? "over_max_bytes" : "not_scanned";
    fileIssues.set(file, reason);
    skipped.push({ path: file, reason });
  }
  // What the scan read through a link out of the repo is not the repo's code.
  for (const file of refused) {
    fileIssues.set(file, "not_scanned");
    skipped.push({ path: file, reason: "not_scanned" });
  }
  skipped.sort((a, b) => compareText(a.path, b.path));

  const errors: ScanManifest["errors"] = input.errors.map((error) => ({
    path: error.path === null ? null : normalizePath(error.path),
    ruleId: error.ruleId,
    type: error.type,
  }));
  for (const error of errors) {
    if (error.path === null) continue;
    const issue = classifyScanError(error.type);
    // A timeout outranks a parse error on the same file; a skip outranks both
    // (the file was not read at all).
    const current = fileIssues.get(error.path);
    if (current === "over_max_bytes" || current === "not_scanned" || current === "TIMEOUT") continue;
    fileIssues.set(error.path, issue);
  }

  const suppressionMarkers = await findSuppressionMarkers(expected);

  return {
    manifest: {
      selectorVersion: MANIFEST_SELECTOR_VERSION,
      filesExpected: expected.length,
      filesScanned: scanned.size,
      skipped: skipped.slice(0, MANIFEST_SKIPPED_CAP),
      errors,
    },
    fileIssues,
    suppressionMarkers,
  };
}

type ExpectedFile = { file: string; realPath: string; size: number };

/**
 * The expected files that resolve inside the repo, with their real path and
 * size, and the `refused` ones: a file gone since the walk (before its resolve
 * or before its stat), or a symlink that leads out of the repo. Nothing reads a
 * refused file, and it never fails the run.
 */
async function resolveExpectedFiles(
  repoPath: string,
  files: string[]
): Promise<{ expected: ExpectedFile[]; refused: string[] }> {
  const expected: ExpectedFile[] = [];
  const refused: string[] = [];
  for (const file of files) {
    const contained = await resolveContainedPath(repoPath, file);
    if (!contained.ok) {
      log.warn("[ChecklistRun] expected file does not resolve inside the repo; skipped, not read", {
        file,
        reason: contained.reason,
      });
      refused.push(file);
      continue;
    }
    const stat = await statIfPresent(contained.realPath);
    if (stat === null) {
      log.warn("[ChecklistRun] expected file is gone since its resolve; skipped, not read", { file });
      refused.push(file);
      continue;
    }
    expected.push({ file, realPath: contained.realPath, size: stat.size });
  }
  return { expected, refused };
}

function isMissingFileError(error: unknown): boolean {
  return (error as { code?: string }).code === "ENOENT";
}

async function statIfPresent(realPath: string): Promise<{ size: number } | null> {
  try {
    return await fs.stat(realPath);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

async function readIfPresent(realPath: string): Promise<string | null> {
  try {
    return await fs.readFile(realPath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

const MARKER_PATTERN = /\b(nosemgrep|nosem)\b/;

async function findSuppressionMarkers(files: ExpectedFile[]): Promise<SuppressionMarker[]> {
  const markers: SuppressionMarker[] = [];
  for (const { file, realPath, size } of files) {
    // A file over the scan limit was not read by the scan either.
    if (size > SCAN_MAX_TARGET_BYTES) continue;
    const text = await readIfPresent(realPath);
    if (text === null) {
      // Gone since the manifest stat'ed it: no markers to report.
      log.warn("[ChecklistRun] expected file is gone before its marker read; no markers read", {
        file,
      });
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const match = MARKER_PATTERN.exec(lines[index]);
      if (!match) continue;
      markers.push({ path: file, line: index + 1, marker: match[1] });
      if (markers.length >= SUPPRESSION_MARKERS_CAP) return markers;
    }
  }
  return markers;
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

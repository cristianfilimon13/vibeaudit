/**
 * Compare two *captured* audit-output snapshot directories and report finding
 * drift per domain.
 *
 * This script does not run the audit pipeline, prompt generator, or the LLM.
 * It only diffs markdown reports that were already produced elsewhere. Use it
 * when you have manually captured "before" and "after" outputs from the same
 * fixture repo and want a quick parser-level findings diff.
 *
 * Usage:
 *   npx tsx scripts/diff-prompt-regression-snapshots.ts \
 *     --beforeDir /path/to/captured-results-old-prompt \
 *     --afterDir /path/to/captured-results-new-prompt \
 *     [--maxCountDelta 1] \
 *     [--maxTitleDelta 1]
 *
 * Expected inputs:
 * - Each directory contains one markdown result file per audited domain.
 * - File names should be stable across both directories. Domain labels are
 *   derived from the file stem, uppercased and normalized.
 * - The caller is responsible for generating the snapshots; this tool only
 *   compares them after the fact.
 *
 * Exit code:
 * - 0 when every domain stays within the configured drift thresholds
 * - 1 when any domain exceeds the thresholds or the inputs are invalid
 */

import fs from "node:fs";
import path from "node:path";

import { parseAuditResult } from "../src/lib/audit/parser";

interface ParsedArgs {
  beforeDir: string;
  afterDir: string;
  maxCountDelta: number;
  maxTitleDelta: number;
}

interface DomainSnapshot {
  domain: string;
  fileName: string;
  findingCount: number;
  titles: string[];
}

function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  const readFlag = (flag: string) => {
    const index = args.indexOf(flag);
    return index === -1 ? null : args[index + 1] ?? null;
  };

  const beforeDir = readFlag("--beforeDir");
  const afterDir = readFlag("--afterDir");
  const maxCountDelta = Number(readFlag("--maxCountDelta") ?? "1");
  const maxTitleDelta = Number(readFlag("--maxTitleDelta") ?? "1");

  if (!beforeDir || !afterDir) {
    throw new Error(
      "Usage: npx tsx scripts/diff-prompt-regression-snapshots.ts --beforeDir <captured-dir> --afterDir <captured-dir> [--maxCountDelta N] [--maxTitleDelta N]"
    );
  }

  return {
    beforeDir: path.resolve(beforeDir),
    afterDir: path.resolve(afterDir),
    maxCountDelta,
    maxTitleDelta,
  };
}

function readSnapshots(dir: string): Map<string, DomainSnapshot> {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Directory not found: ${dir}`);
  }

  const files = fs
    .readdirSync(dir)
    .filter((file) => file.toLowerCase().endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    throw new Error(`No markdown files found in ${dir}`);
  }

  const snapshots = new Map<string, DomainSnapshot>();

  for (const fileName of files) {
    const fullPath = path.join(dir, fileName);
    const markdown = fs.readFileSync(fullPath, "utf8");
    const parsed = parseAuditResult(markdown);
    const domain = normalizeDomain(fileName);

    snapshots.set(domain, {
      domain,
      fileName,
      findingCount: parsed.findings.length,
      titles: parsed.findings.map((finding) => finding.title.trim()).filter(Boolean).sort(),
    });
  }

  return snapshots;
}

function normalizeDomain(fileName: string): string {
  return path
    .basename(fileName, path.extname(fileName))
    .replace(/^\d+[_-]*/, "")
    .replace(/\s+/g, "_")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toUpperCase();
}

function diffTitles(before: string[], after: string[]) {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);

  const removed = before.filter((title) => !afterSet.has(title));
  const added = after.filter((title) => !beforeSet.has(title));

  return { added, removed };
}

function main() {
  const args = parseArgs();
  const before = readSnapshots(args.beforeDir);
  const after = readSnapshots(args.afterDir);
  const domains = [...new Set([...before.keys(), ...after.keys()])].sort();

  let hasFailure = false;

  console.log("Captured audit snapshot diff");
  console.log(`before: ${args.beforeDir}`);
  console.log(`after:  ${args.afterDir}`);
  console.log("mode:   compares existing markdown snapshots only");
  console.log("");

  for (const domain of domains) {
    const previous = before.get(domain);
    const next = after.get(domain);

    if (!previous || !next) {
      hasFailure = true;
      console.log(`FAIL ${domain}`);
      console.log(`  missing snapshot: ${!previous ? "before" : "after"}`);
      continue;
    }

    const countDelta = next.findingCount - previous.findingCount;
    const titleDiff = diffTitles(previous.titles, next.titles);
    const titleDelta = titleDiff.added.length + titleDiff.removed.length;
    const withinThreshold =
      Math.abs(countDelta) <= args.maxCountDelta && titleDelta <= args.maxTitleDelta;

    if (!withinThreshold) {
      hasFailure = true;
    }

    console.log(`${withinThreshold ? "PASS" : "FAIL"} ${domain}`);
    console.log(
      `  findings: ${previous.findingCount} -> ${next.findingCount} (delta ${formatSigned(countDelta)})`
    );
    console.log(
      `  title drift: +${titleDiff.added.length} / -${titleDiff.removed.length}`
    );

    if (titleDiff.added.length > 0) {
      console.log(`  added: ${titleDiff.added.join(" | ")}`);
    }
    if (titleDiff.removed.length > 0) {
      console.log(`  removed: ${titleDiff.removed.join(" | ")}`);
    }
  }

  if (hasFailure) {
    process.exitCode = 1;
    console.log("");
    console.log("Regression threshold exceeded.");
    return;
  }

  console.log("");
  console.log("No material finding drift detected across the captured snapshots.");
}

function formatSigned(value: number) {
  return value > 0 ? `+${value}` : `${value}`;
}

main();

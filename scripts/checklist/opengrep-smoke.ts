#!/usr/bin/env npx tsx
/**
 * Smoke test: run the fixture rules through the Opengrep wrapper and
 * print the pinned version plus the sorted matches.
 *
 * Usage:
 *   bash scripts/checklist/install-opengrep.sh && npx tsx scripts/checklist/opengrep-smoke.ts
 *
 * Exits 1 when the binary is not the pinned build, when the scan fails, or
 * when the fixture yields no match (a smoke that finds nothing proves nothing).
 * Read-only: scans tests/fixtures/checklist/opengrep-smoke, writes nothing.
 */
import "dotenv/config";
import path from "node:path";

import {
  runOpengrepScan,
  verifyOpengrepBinary,
} from "../../src/lib/checklist/opengrep/run";
import { OPENGREP_VERSION } from "../../src/lib/checklist/opengrep/version";

const FIXTURE_DIR = path.resolve(
  __dirname,
  "../../tests/fixtures/checklist/opengrep-smoke"
);

async function main(): Promise<void> {
  const binary = await verifyOpengrepBinary();
  console.log(`OPENGREP_VERSION ${OPENGREP_VERSION}`);
  console.log(`binary           ${binary.path}`);
  console.log(`version          ${binary.version}`);
  console.log(`sha256           ${binary.sha256}`);

  const output = await runOpengrepScan({
    cwd: FIXTURE_DIR,
    rulesPath: path.join(FIXTURE_DIR, "rules.yaml"),
  });

  console.log(`\nscan version     ${output.version}`);
  console.log(`fixture          ${path.relative(process.cwd(), FIXTURE_DIR)}`);
  console.log(`scanned paths    ${output.scannedPaths.join(", ") || "(none)"}`);
  console.log(
    `\nmatches (${output.matches.length}), sorted by ruleId, path, startLine, startCol:`
  );
  for (const match of output.matches) {
    const location = `${match.path}:${match.startLine}:${match.startCol}`;
    const metavars = Object.entries(match.metavars)
      .map(([name, value]) => `${name}=${value}`)
      .join(" ");
    console.log(`  ${match.ruleId.padEnd(22)} ${location.padEnd(36)} ${metavars}`);
  }
  console.log(
    `\nerrors (${output.errors.length})${output.errors.length === 0 ? "" : ":"}`
  );
  for (const error of output.errors) {
    console.log(`  ${error.type} ${error.path ?? "-"} ${error.message}`);
  }

  if (output.version !== OPENGREP_VERSION) {
    throw new Error(
      `scan ran on Opengrep ${output.version}, expected ${OPENGREP_VERSION}`
    );
  }
  if (output.matches.length === 0) {
    throw new Error("the fixture produced no match");
  }
}

main().catch((error: unknown) => {
  console.error(
    `opengrep-smoke failed: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exit(1);
});

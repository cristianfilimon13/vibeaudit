/**
 * The wrapper against the REAL pinned Opengrep binary.
 * Run: npx vitest run -c vitest.checklist-engine.config.ts
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  currentOpengrepPlatform,
  OpengrepBinaryError,
  runOpengrepScan,
  validateOpengrepRules,
  verifyOpengrepBinary,
} from "@/lib/checklist/opengrep/run";
import {
  OPENGREP_SHA256,
  OPENGREP_VERSION,
} from "@/lib/checklist/opengrep/version";

const FIXTURE_DIR = path.resolve(
  __dirname,
  "../fixtures/checklist/opengrep-smoke"
);
const FIXTURE_RULES = path.join(FIXTURE_DIR, "rules.yaml");
const ITEMS_ROUTE = "src/app/api/items/route.ts";
const HEALTH_ROUTE = "src/app/api/health/route.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("pinned binary", () => {
  afterEach(() => {
    delete process.env.OPENGREP_BIN;
  });

  it("verifyOpengrepBinary returns the pinned version and this platform's sha256", async () => {
    const verified = await verifyOpengrepBinary();
    expect(verified.version).toBe(OPENGREP_VERSION);
    expect(verified.sha256).toBe(OPENGREP_SHA256[currentOpengrepPlatform()]);
    expect(path.isAbsolute(verified.path)).toBe(true);
  });

  it("a fake binary is refused on its sha256 and never runs", async () => {
    const dir = makeTempDir("vibeaudit-og-fake-");
    const fake = path.join(dir, "opengrep");
    const ranMarker = path.join(dir, "ran");
    writeFileSync(fake, `#!/bin/sh\ntouch '${ranMarker}'\necho ${OPENGREP_VERSION}\n`);
    chmodSync(fake, 0o755);
    process.env.OPENGREP_BIN = fake;

    const error = await verifyOpengrepBinary().then(
      () => null,
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(OpengrepBinaryError);
    expect((error as Error).message).toContain(
      `is not the pinned ${currentOpengrepPlatform()} build`
    );
    expect((error as Error).message).toContain(
      `expected ${OPENGREP_SHA256[currentOpengrepPlatform()]}`
    );
    expect(existsSync(ranMarker)).toBe(false);
  });

  it("OPENGREP_BIN pointing at nothing throws OpengrepBinaryError, with no fallback", async () => {
    process.env.OPENGREP_BIN = path.join(makeTempDir("vibeaudit-og-none-"), "opengrep");
    await expect(verifyOpengrepBinary()).rejects.toThrow(OpengrepBinaryError);
    await expect(verifyOpengrepBinary()).rejects.toThrow(/install-opengrep\.sh/);
  });
});

describe("runOpengrepScan on the smoke fixture", () => {
  it("--disable-nosem still reports the match on the line with a `nosemgrep` comment", async () => {
    const output = await runOpengrepScan({ cwd: FIXTURE_DIR, rulesPath: FIXTURE_RULES });

    expect(output.version).toBe(OPENGREP_VERSION);
    const suppressed = output.matches.filter(
      (match) => match.path === HEALTH_ROUTE && match.ruleId === "smoke.prisma-call"
    );
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0].lines).toContain("nosemgrep");
    expect(suppressed[0].metavars).toEqual({ $METHOD: "count", $MODEL: "user" });
  });

  it("returns every match sorted by (ruleId, path, startLine, startCol), ids verbatim from the YAML", async () => {
    const output = await runOpengrepScan({ cwd: FIXTURE_DIR, rulesPath: FIXTURE_RULES });

    expect(
      output.matches.map((m) => [m.ruleId, m.path, m.startLine, m.startCol])
    ).toEqual([
      ["smoke.prisma-call", HEALTH_ROUTE, 9, 23],
      ["smoke.prisma-call", ITEMS_ROUTE, 7, 23],
      ["smoke.prisma-call", ITEMS_ROUTE, 13, 22],
      ["smoke.route-handler", HEALTH_ROUTE, 8, 1],
      ["smoke.route-handler", ITEMS_ROUTE, 6, 1],
      ["smoke.route-handler", ITEMS_ROUTE, 11, 1],
    ]);
    expect(output.scannedPaths).toEqual([HEALTH_ROUTE, ITEMS_ROUTE]);
    expect(output.errors).toEqual([]);
  });

  it("targets: [file] scans only that file", async () => {
    const output = await runOpengrepScan({
      cwd: FIXTURE_DIR,
      rulesPath: FIXTURE_RULES,
      targets: [ITEMS_ROUTE],
    });

    expect(output.scannedPaths).toEqual([ITEMS_ROUTE]);
    expect(new Set(output.matches.map((m) => m.path))).toEqual(new Set([ITEMS_ROUTE]));
  });
});

// Trial copies live under CLONE_BASE_DIR, which locally is `repos/` inside the
// vibeaudit checkout — and `/repos/` is in its .gitignore. Opengrep honours the
// enclosing repo's ignore rules by default, so it scanned 0 files there and every
// compile candidate fell to ZERO_ELEMENTS. The walker already picks the files.
describe("a target directory the enclosing git repo ignores", () => {
  let scanDir: string;

  beforeAll(() => {
    const outer = makeTempDir("vibeaudit-og-gitignored-");
    execFileSync("git", ["init", "-q"], { cwd: outer });
    writeFileSync(path.join(outer, ".gitignore"), "/repos/\n");
    scanDir = path.join(outer, "repos", "trial");
    mkdirSync(path.join(scanDir, "src/app/api/items"), { recursive: true });
    copyFileSync(path.join(FIXTURE_DIR, ITEMS_ROUTE), path.join(scanDir, ITEMS_ROUTE));
  });

  it("is still scanned", async () => {
    const output = await runOpengrepScan({ cwd: scanDir, rulesPath: FIXTURE_RULES });

    expect(output.scannedPaths).toEqual([ITEMS_ROUTE]);
    expect(output.matches.some((m) => m.path === ITEMS_ROUTE)).toBe(true);
  });
});

describe("--max-target-bytes 5000000", () => {
  let repo: string;

  beforeAll(() => {
    repo = makeTempDir("vibeaudit-og-big-");
    mkdirSync(path.join(repo, "src"));
    copyFileSync(path.join(FIXTURE_DIR, ITEMS_ROUTE), path.join(repo, "src/small.ts"));
    // > 5 MB, and it DOES contain a match: skipping it must be silent.
    const padding = `export const pad = "${"x".repeat(1000)}";\n`.repeat(5_200);
    writeFileSync(
      path.join(repo, "src/big.ts"),
      `const rows = prisma.user.findMany({});\n${padding}`
    );
  });

  it("drops a file over 5 MB from scannedPaths without an error", async () => {
    const output = await runOpengrepScan({ cwd: repo, rulesPath: FIXTURE_RULES });

    expect(output.scannedPaths).toEqual(["src/small.ts"]);
    expect(output.matches.some((m) => m.path === "src/big.ts")).toBe(false);
    expect(output.matches.some((m) => m.path === "src/small.ts")).toBe(true);
    expect(output.errors).toEqual([]);
  });
});

describe("validateOpengrepRules", () => {
  it("accepts the fixture rules", async () => {
    await expect(validateOpengrepRules(FIXTURE_RULES)).resolves.toEqual({ ok: true });
  });

  it("rejects a rule with no pattern and names the rule in the message", async () => {
    const dir = makeTempDir("vibeaudit-og-invalid-");
    const rulesPath = path.join(dir, "rules.yaml");
    writeFileSync(
      rulesPath,
      [
        "rules:",
        "  - id: auth.session-check.inventory",
        "    languages: [typescript]",
        "    severity: WARNING",
        "    message: typo in the pattern key",
        "    patern: getSession(...)",
        "",
      ].join("\n")
    );

    const result = await validateOpengrepRules(rulesPath);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain("auth.session-check.inventory");
  });
});

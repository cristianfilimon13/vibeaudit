// @vitest-environment node
/**
 * The scan manifest: expected set per rule language,
 * reconciliation with the scanned paths (over_max_bytes / not_scanned), error
 * classification, and the nosemgrep / nosem markers. An expected file that does
 * not resolve inside the repo is never read and is skipped as not_scanned, so a
 * check over it never reads PASS.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  buildScanManifest,
  classifyScanError,
  filterFilesByLanguages,
  MANIFEST_SELECTOR_VERSION,
  SCAN_MAX_TARGET_BYTES,
} from "@/lib/checklist/run/manifest";
import { evaluateCompiled } from "@/lib/checklist/run/evaluate-compiled";

let repo: string;

beforeAll(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), "checklist-manifest-"));
  await fs.mkdir(path.join(repo, "src"), { recursive: true });
  await fs.writeFile(path.join(repo, "src/a.ts"), "export function a() {}\n");
  await fs.writeFile(path.join(repo, "src/b.ts"), "export function b() { // nosemgrep\n}\n// nosem: rule\n");
  await fs.writeFile(path.join(repo, "src/c.ts"), "export const c = 1;\n");
  await fs.writeFile(path.join(repo, "src/huge.ts"), "x".repeat(SCAN_MAX_TARGET_BYTES + 1));
  await fs.writeFile(path.join(repo, "README.md"), "nosemgrep in docs\n");
});

afterAll(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

const FILES = ["README.md", "src/a.ts", "src/b.ts", "src/c.ts", "src/huge.ts"];

describe("filterFilesByLanguages", () => {
  it("keeps only the files of the rule languages", () => {
    expect(filterFilesByLanguages(FILES, ["typescript"])).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/huge.ts"]);
  });

  it("expects every file for a generic or unknown language", () => {
    expect(filterFilesByLanguages(FILES, ["generic"])).toHaveLength(FILES.length);
    expect(filterFilesByLanguages(FILES, ["brainfuck"])).toHaveLength(FILES.length);
  });

  it("expects nothing when no rule ran", () => {
    expect(filterFilesByLanguages(FILES, [])).toEqual([]);
  });
});

describe("classifyScanError", () => {
  it("maps timeouts and memory to TIMEOUT, the rest to PARSE_ERROR", () => {
    expect(classifyScanError("Timeout")).toBe("TIMEOUT");
    expect(classifyScanError("OutOfMemory")).toBe("TIMEOUT");
    expect(classifyScanError("Syntax error")).toBe("PARSE_ERROR");
  });
});

describe("buildScanManifest", () => {
  it("reconciles the expected set with what the scan read", async () => {
    const { manifest, fileIssues, suppressionMarkers } = await buildScanManifest({
      repoPath: repo,
      files: FILES,
      languages: ["typescript"],
      scannedPaths: ["src/a.ts", "src/b.ts"],
      errors: [{ path: "src/b.ts", ruleId: "r1", type: "Syntax error" }],
    });

    expect(manifest.selectorVersion).toBe(MANIFEST_SELECTOR_VERSION);
    expect(manifest.filesExpected).toBe(4);
    expect(manifest.filesScanned).toBe(2);
    expect(manifest.skipped).toEqual([
      { path: "src/c.ts", reason: "not_scanned" },
      { path: "src/huge.ts", reason: "over_max_bytes" },
    ]);
    expect(manifest.errors).toEqual([{ path: "src/b.ts", ruleId: "r1", type: "Syntax error" }]);
    expect(Object.fromEntries(fileIssues)).toEqual({
      "src/b.ts": "PARSE_ERROR",
      "src/c.ts": "not_scanned",
      "src/huge.ts": "over_max_bytes",
    });
    // Markers only in the expected set (README.md is not), never in the skipped huge file.
    expect(suppressionMarkers).toEqual([
      { path: "src/b.ts", line: 1, marker: "nosemgrep" },
      { path: "src/b.ts", line: 3, marker: "nosem" },
    ]);
  });

  it("a skip outranks an error on the same file", async () => {
    const { fileIssues } = await buildScanManifest({
      repoPath: repo,
      files: FILES,
      languages: ["typescript"],
      scannedPaths: ["src/a.ts", "src/b.ts"],
      errors: [{ path: "src/c.ts", ruleId: null, type: "Timeout" }],
    });
    expect(fileIssues.get("src/c.ts")).toBe("not_scanned");
  });

  it("keeps an error without a path in the manifest only", async () => {
    const { manifest, fileIssues } = await buildScanManifest({
      repoPath: repo,
      files: FILES,
      languages: ["typescript"],
      scannedPaths: ["src/a.ts", "src/b.ts", "src/c.ts"],
      errors: [{ path: null, ruleId: "r1", type: "Rule parse error" }],
    });
    expect(manifest.errors).toHaveLength(1);
    expect([...fileIssues.keys()]).toEqual(["src/huge.ts"]);
  });
});

describe("buildScanManifest — paths that do not resolve inside the repo", () => {
  let outside: string;

  beforeAll(async () => {
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "checklist-manifest-outside-"));
    await fs.writeFile(path.join(outside, "leak.ts"), "export const leak = 1; // nosemgrep\n");
    await fs.symlink(path.join(outside, "leak.ts"), path.join(repo, "src/link.ts"));
  });

  afterAll(async () => {
    await fs.rm(path.join(repo, "src/link.ts"), { force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("skips a ../ path and a symlink out of the repo as not_scanned, unread", async () => {
    const escaping = `../${path.basename(outside)}/leak.ts`;
    const { manifest, fileIssues, suppressionMarkers } = await buildScanManifest({
      repoPath: repo,
      files: ["src/a.ts", "src/link.ts", escaping],
      languages: ["typescript"],
      // A scan that followed the link lists it as read: the manifest does not trust that.
      scannedPaths: ["src/a.ts", "src/link.ts"],
      errors: [{ path: "src/link.ts", ruleId: "r1", type: "Timeout" }],
    });

    // filesExpected counts the files the scan can read; the refused ones are skipped.
    expect(manifest.filesExpected).toBe(1);
    expect(manifest.filesScanned).toBe(2);
    expect(manifest.skipped).toEqual([
      { path: escaping, reason: "not_scanned" },
      { path: "src/link.ts", reason: "not_scanned" },
    ]);
    expect(Object.fromEntries(fileIssues)).toEqual({
      [escaping]: "not_scanned",
      "src/link.ts": "not_scanned",
    });
    // The outside file has a marker: it shows only if the manifest read it.
    expect(suppressionMarkers).toEqual([]);
  });

  it("skips a file removed between its resolve and its stat as not_scanned", async () => {
    await fs.writeFile(path.join(repo, "src/racy.ts"), "export const racy = 1;\n");
    const realStat = fs.stat.bind(fs);
    // The file disappears right before the manifest stats it.
    const statSpy = vi.spyOn(fs, "stat").mockImplementation(async (target, ...rest) => {
      if (String(target).endsWith(`${path.sep}racy.ts`)) {
        await fs.rm(target, { force: true });
      }
      return realStat(target, ...rest);
    });

    try {
      const { manifest, fileIssues } = await buildScanManifest({
        repoPath: repo,
        files: ["src/a.ts", "src/racy.ts"],
        languages: ["typescript"],
        scannedPaths: ["src/a.ts"],
        errors: [],
      });

      expect(manifest.filesExpected).toBe(1);
      expect(manifest.skipped).toEqual([{ path: "src/racy.ts", reason: "not_scanned" }]);
      expect(Object.fromEntries(fileIssues)).toEqual({ "src/racy.ts": "not_scanned" });
    } finally {
      statSpy.mockRestore();
      await fs.rm(path.join(repo, "src/racy.ts"), { force: true });
    }
  });

  it("reads no markers from a file removed before the marker read, and does not fail", async () => {
    await fs.writeFile(path.join(repo, "src/racy.ts"), "export const racy = 1; // nosemgrep\n");
    const realReadFile = fs.readFile.bind(fs);
    // The file disappears right before the marker read.
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(async (target, ...rest) => {
      if (String(target).endsWith(`${path.sep}racy.ts`)) {
        await fs.rm(String(target), { force: true });
      }
      return realReadFile(target, ...rest);
    });

    try {
      const { manifest, suppressionMarkers } = await buildScanManifest({
        repoPath: repo,
        files: ["src/b.ts", "src/racy.ts"],
        languages: ["typescript"],
        scannedPaths: ["src/b.ts", "src/racy.ts"],
        errors: [],
      });

      expect(manifest.filesExpected).toBe(2);
      expect(suppressionMarkers).toEqual([
        { path: "src/b.ts", line: 1, marker: "nosemgrep" },
        { path: "src/b.ts", line: 3, marker: "nosem" },
      ]);
    } finally {
      readSpy.mockRestore();
      await fs.rm(path.join(repo, "src/racy.ts"), { force: true });
    }
  });

  it("skips a file gone since the walk as not_scanned instead of failing", async () => {
    const { manifest, fileIssues } = await buildScanManifest({
      repoPath: repo,
      files: ["src/a.ts", "src/gone.ts"],
      languages: ["typescript"],
      scannedPaths: ["src/a.ts"],
      errors: [],
    });

    expect(manifest.filesExpected).toBe(1);
    expect(manifest.skipped).toEqual([{ path: "src/gone.ts", reason: "not_scanned" }]);
    expect(Object.fromEntries(fileIssues)).toEqual({ "src/gone.ts": "not_scanned" });
  });

  it.each([
    ["a symlink out of the repo", "src/link.ts"],
    ["a file gone since the walk", "src/gone.ts"],
  ])("a compiled check over a clean element and %s is not a PASS", async (_label, refused) => {
    const { fileIssues } = await buildScanManifest({
      repoPath: repo,
      files: ["src/a.ts", refused],
      languages: ["typescript"],
      scannedPaths: ["src/a.ts"],
      errors: [],
    });

    const evaluation = evaluateCompiled({
      inventory: [{ path: "src/a.ts", startLine: 1, endLine: 1, elementKey: "a", snippet: "export function a() {}" }],
      violations: [],
      expected: { count: 2, files: ["src/a.ts", refused] },
      fileIssues,
    });

    expect(evaluation.status).toBe("CANNOT_EVALUATE");
    expect(evaluation.reason).toBe("FILE_SKIPPED");
    expect(evaluation.elements.map((element) => [element.filePath, element.verdict])).toEqual([
      ["src/a.ts", "PASS"],
      [refused, "CANNOT_EVALUATE"],
    ]);
  });
});

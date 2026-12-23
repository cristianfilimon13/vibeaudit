// @vitest-environment node
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { UnsafePathError } from "@/lib/checklist/compile/trial-copy";
import { evaluateCompiled, type FileIssue } from "@/lib/checklist/run/evaluate-compiled";
import { RepoLines, SNIPPET_MAX_CHARS, resolveMatches } from "@/lib/checklist/run/scan";
import type { OpengrepMatch } from "@/lib/checklist/opengrep/run";

/**
 * The checklist snippet is read from the audited repo and cut at
 * SNIPPET_MAX_CHARS. The redaction runs first: a connection string cut before
 * its `@` no longer matches, and its user and password would stay in clear.
 */

// Line 1 fills the snippet up to just before the cut; line 2 is a connection
// string whose password crosses SNIPPET_MAX_CHARS.
const FILLER = "a".repeat(SNIPPET_MAX_CHARS - 30);
const CONNECTION = "postgres://admin_user:hunter2secret@db.internal:5432/app";

describe("RepoLines.slice", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "vibeaudit-repo-lines-"));
    await fs.writeFile(path.join(root, "config.ts"), `${FILLER}\n${CONNECTION}\n`);
    // The cut must fall inside the password for the test to mean anything.
    const passwordStart = FILLER.length + 1 + "postgres://admin_user:".length;
    expect(passwordStart).toBeLessThan(SNIPPET_MAX_CHARS);
    expect(passwordStart + "hunter2secret".length).toBeGreaterThan(SNIPPET_MAX_CHARS);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("redacts a connection string that crosses the cut, then cuts", async () => {
    const snippet = await new RepoLines(root).slice("config.ts", 1, 2);

    expect(snippet.length).toBeLessThanOrEqual(SNIPPET_MAX_CHARS);
    expect(snippet.startsWith(FILLER)).toBe(true);
    expect(snippet).not.toContain("hunter2");
    expect(snippet).not.toContain("admin_user");
  });

  it("gives resolveMatches the redacted snippet", async () => {
    const match: OpengrepMatch = {
      ruleId: "db-url-in-source",
      path: "config.ts",
      startLine: 1,
      startCol: 1,
      endLine: 2,
      endCol: CONNECTION.length + 1,
      lines: `${FILLER}\n${CONNECTION}`,
      metavars: {},
    };

    const [resolved] = await resolveMatches([match], new RepoLines(root), new Map());

    expect(resolved.snippet.length).toBeLessThanOrEqual(SNIPPET_MAX_CHARS);
    expect(resolved.snippet).not.toContain("hunter2");
    expect(resolved.snippet).not.toContain("admin_user");
  });
});

describe("RepoLines.lines — paths that leave the repo", () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "vibeaudit-repo-lines-"));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "vibeaudit-repo-lines-outside-"));
    await fs.writeFile(path.join(outside, "secret.ts"), "export const leaked = 1;\n");
    await fs.writeFile(path.join(root, "inside.ts"), "export const inside = 1;\n");
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("refuses a symlink that leads out of the repo and never reads its target", async () => {
    await fs.symlink(path.join(outside, "secret.ts"), path.join(root, "link.ts"));

    await expect(new RepoLines(root).lines("link.ts")).rejects.toBeInstanceOf(UnsafePathError);
  });

  it("resolves a match behind a symlink that leads out without reading it; its check reads FILE_SKIPPED", async () => {
    // The file was regular at scan time and is a link out by match resolution.
    await fs.symlink(path.join(outside, "secret.ts"), path.join(root, "link.ts"));
    const lines = new RepoLines(root);
    const fileIssues = new Map<string, FileIssue>();

    const inventory = await resolveMatches(
      [repoMatch("check.inventory", "inside.ts"), repoMatch("check.inventory", "link.ts")],
      lines,
      fileIssues
    );
    const violations = await resolveMatches([repoMatch("check.violation", "link.ts")], lines, fileIssues);

    expect(fileIssues.get("link.ts")).toBe("not_scanned");
    expect(fileIssues.has("inside.ts")).toBe(false);
    expect([...inventory, ...violations].map((match) => match.snippet).join("\n")).not.toContain("leaked");
    expect(inventory.find((match) => match.path === "inside.ts")?.snippet).toBe("export const inside = 1;");

    const evaluation = evaluateCompiled({ inventory, violations, expected: null, fileIssues });

    expect(evaluation.status).toBe("CANNOT_EVALUATE");
    expect(evaluation.reason).toBe("FILE_SKIPPED");
    expect(evaluation.elements.map((element) => [element.filePath, element.verdict])).toEqual([
      ["inside.ts", "PASS"],
      ["link.ts", "CANNOT_EVALUATE"],
    ]);
  });

  it.each(["PARSE_ERROR", "TIMEOUT"] as const)(
    "marks a refused file not_scanned even when the scan reported %s for it",
    async (scanIssue) => {
      await fs.symlink(path.join(outside, "secret.ts"), path.join(root, "link.ts"));
      const lines = new RepoLines(root);
      const fileIssues = new Map<string, FileIssue>([["link.ts", scanIssue]]);

      const inventory = await resolveMatches([repoMatch("check.inventory", "link.ts")], lines, fileIssues);
      const violations = await resolveMatches([repoMatch("check.violation", "link.ts")], lines, fileIssues);

      expect(fileIssues.get("link.ts")).toBe("not_scanned");
      const evaluation = evaluateCompiled({ inventory, violations, expected: null, fileIssues });
      expect(evaluation.status).toBe("CANNOT_EVALUATE");
      expect(evaluation.reason).toBe("FILE_SKIPPED");
      expect(evaluation.elements.map((element) => [element.filePath, element.verdict])).toEqual([
        ["link.ts", "CANNOT_EVALUATE"],
      ]);
    }
  );

  it("reads FILE_SKIPPED when the only match in a refused file is a violation", async () => {
    await fs.symlink(path.join(outside, "secret.ts"), path.join(root, "link.ts"));
    const lines = new RepoLines(root);
    const fileIssues = new Map<string, FileIssue>();

    const inventory = await resolveMatches([repoMatch("check.inventory", "inside.ts")], lines, fileIssues);
    const violations = await resolveMatches([repoMatch("check.violation", "link.ts")], lines, fileIssues);

    const evaluation = evaluateCompiled({ inventory, violations, expected: null, fileIssues });

    // The check never passes on a violation it could not read.
    expect(evaluation.status).toBe("CANNOT_EVALUATE");
    expect(evaluation.reason).toBe("FILE_SKIPPED");
    expect(evaluation.elements.map((element) => [element.filePath, element.verdict])).toEqual([
      ["inside.ts", "PASS"],
      ["link.ts", "CANNOT_EVALUATE"],
    ]);
  });

  it("reads a symlink that stays inside the repo", async () => {
    await fs.symlink(path.join(root, "inside.ts"), path.join(root, "alias.ts"));

    await expect(new RepoLines(root).lines("alias.ts")).resolves.toEqual(["export const inside = 1;", ""]);
  });
});

function repoMatch(ruleId: string, file: string): OpengrepMatch {
  return { ruleId, path: file, startLine: 1, startCol: 1, endLine: 1, endCol: 2, lines: "", metavars: {} };
}

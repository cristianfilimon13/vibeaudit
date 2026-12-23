// @vitest-environment node
/**
 * The judge elements: the ±40-line slice, the 6 000-char
 * cap, the sort on elementKey, the cap of 50, and an unreadable file.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  buildJudgeElements,
  JUDGE_ELEMENT_CAP,
  JUDGE_ELEMENT_MAX_CHARS,
  sliceAroundLine,
} from "@/lib/checklist/judge/elements";

let repo: string;

function write(rel: string, content: string): void {
  const full = path.join(repo, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function numbered(count: number, width = 0): string {
  return Array.from({ length: count }, (_, i) => `line ${i + 1}`.padEnd(width, "x")).join("\n");
}

beforeEach(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), "judge-elements-"));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("sliceAroundLine", () => {
  it("keeps 40 lines on each side of the target", () => {
    const slice = sliceAroundLine(numbered(200), 100).split("\n");
    expect(slice).toHaveLength(81);
    expect(slice[0]).toBe("line 60");
    expect(slice[80]).toBe("line 140");
  });

  it("clips at the start and the end of the file", () => {
    expect(sliceAroundLine(numbered(200), 1).split("\n")).toHaveLength(41);
    expect(sliceAroundLine(numbered(10), 5).split("\n")).toHaveLength(10);
  });

  it("shrinks the window symmetrically to stay within 6 000 chars", () => {
    const slice = sliceAroundLine(numbered(200, 199), 100);
    expect(slice.length).toBeLessThanOrEqual(JUDGE_ELEMENT_MAX_CHARS);
    const lines = slice.split("\n");
    const target = lines.indexOf("line 100".padEnd(199, "x"));
    expect(target).toBeGreaterThan(0);
    expect(lines.length - 1 - target).toBe(target);
  });

  it("cuts a single line longer than the cap", () => {
    expect(sliceAroundLine("a".repeat(10_000), 1)).toHaveLength(JUDGE_ELEMENT_MAX_CHARS);
  });
});

describe("buildJudgeElements", () => {
  it.each([
    ["check();\n", 1],
    ["check();\r\n\r\n", 2],
    ["\n\n\n", 3],
    ["", 0],
  ] as const)("counts physical lines in %j", async (source, endLine) => {
    write("one.ts", source);
    const [element] = await buildJudgeElements({
      repoPath: repo,
      elements: [{ elementKey: "one", filePath: "one.ts", lineNumber: 1 }],
    });
    expect(element).toMatchObject({ startLine: endLine ? 1 : 0, endLine });
  });

  it("reads the slice, hashes it with sha256 and sorts on elementKey", async () => {
    write("src/a.ts", numbered(100));
    write("src/b.ts", numbered(5));

    const elements = await buildJudgeElements({
      repoPath: repo,
      elements: [
        { elementKey: "zz", filePath: "src/a.ts", lineNumber: 50 },
        { elementKey: "aa", filePath: "src/b.ts", lineNumber: 2 },
      ],
    });

    expect(elements.map((e) => e.elementKey)).toEqual(["aa", "zz"]);
    expect(elements[0].content).toBe(numbered(5));
    expect(elements[0]).toMatchObject({ startLine: 1, endLine: 5 });
    expect(elements[0].contentHash).toBe(createHash("sha256").update(numbered(5)).digest("hex"));
    expect(elements[1].content.split("\n")[0]).toBe("line 10");
    expect(elements[1]).toMatchObject({ filePath: "src/a.ts", lineNumber: 50, startLine: 10, endLine: 90 });
  });

  it("reports the actual line range after shrinking the slice or cutting a long target line", async () => {
    const source = numbered(200, 199);
    write("wide.ts", source);
    write("long.ts", `first\n${"x".repeat(10_000)}\nlast`);
    const [wide, long] = await buildJudgeElements({
      repoPath: repo,
      elements: [
        { elementKey: "a", filePath: "wide.ts", lineNumber: 100 },
        { elementKey: "b", filePath: "long.ts", lineNumber: 2 },
      ],
    });

    expect(wide).toMatchObject({ startLine: 86, endLine: 114 });
    expect(wide.content).toBe(source.split("\n").slice(85, 114).join("\n"));
    expect(long).toMatchObject({ startLine: 2, endLine: 2, content: "x".repeat(JUDGE_ELEMENT_MAX_CHARS) });
  });

  it("keeps at most 50 elements, the first 50 by elementKey", async () => {
    write("src/a.ts", numbered(3));
    const refs = Array.from({ length: 60 }, (_, i) => ({
      elementKey: `k${String(59 - i).padStart(2, "0")}`,
      filePath: "src/a.ts",
      lineNumber: 1,
    }));

    const elements = await buildJudgeElements({ repoPath: repo, elements: refs });

    expect(elements).toHaveLength(JUDGE_ELEMENT_CAP);
    expect(elements[0].elementKey).toBe("k00");
    expect(elements[49].elementKey).toBe("k49");
  });

  it("gives an unreadable or escaping path empty content instead of throwing", async () => {
    const elements = await buildJudgeElements({
      repoPath: repo,
      elements: [
        { elementKey: "a", filePath: "missing.ts", lineNumber: 1 },
        { elementKey: "b", filePath: "../outside.ts", lineNumber: 1 },
      ],
    });
    expect(elements.map((e) => e.content)).toEqual(["", ""]);
  });

  it("reads a symlink out of the repo as missing, and still reads the other elements", async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), "judge-elements-outside-"));
    try {
      writeFileSync(path.join(outside, "secret.ts"), "OUTSIDE SECRET\n");
      symlinkSync(path.join(outside, "secret.ts"), path.join(repo, "link.ts"));
      write("inside.ts", numbered(3));

      const elements = await buildJudgeElements({
        repoPath: repo,
        elements: [
          { elementKey: "a", filePath: "link.ts", lineNumber: 1 },
          { elementKey: "b", filePath: "inside.ts", lineNumber: 1 },
        ],
      });

      expect(elements.map((e) => e.content)).toEqual(["", numbered(3)]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

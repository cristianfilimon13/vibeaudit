/**
 * A JUDGED check whose element file became a link out of the repository after
 * the graph listed it: that file has no first line to anchor on and no content
 * for the judge, and the rest of the check is judged as usual. The check never
 * fails as a whole on it.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { JudgeElement, JudgeSession } from "@/lib/checklist/judge/judge";
import { evaluateJudged } from "@/lib/checklist/run/evaluate-judged";
import { RepoLines } from "@/lib/checklist/run/scan";

let parent: string;
let repo: string;

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "vibeaudit-judged-paths-"));
  repo = join(parent, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src", "a.ts"), "export function a() {}\n");
  await writeFile(join(parent, "secret.ts"), "TOKEN=outside\n");
  // Listed by the graph as a file of the repo, now a link out of it.
  await symlink(join(parent, "secret.ts"), join(repo, "src", "b.ts"));
});

afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
});

describe("evaluateJudged — an element file that leads out of the repository", () => {
  it("judges the other elements and gives the judge no content from outside", async () => {
    const seen: JudgeElement[] = [];
    const session = {
      judgeItem: vi.fn(async (input: { elements: JudgeElement[] }) => {
        seen.push(...input.elements);
        return {
          elements: input.elements.map((element) => ({
            elementKey: element.elementKey,
            status: "PASS" as const,
            reason: null,
            answers: [],
          })),
          observations: [],
          elementCapHit: false,
        };
      }),
      stats: () => ({ calls: 0, cacheHits: 0, costUsd: 0, budgetExceeded: false }),
    } as unknown as JudgeSession;

    const result = await evaluateJudged({
      item: {
        checkKey: "SEC-J-1",
        class: "JUDGED",
        severity: "MEDIUM",
        criterion: "each function validates its input",
        question: null,
        contentHash: "hash-j",
      },
      inventory: [],
      expected: { count: 2, files: ["src/a.ts", "src/b.ts"] },
      fileIssues: new Map(),
      repoPath: repo,
      lines: new RepoLines(repo),
      session,
    });

    expect(result.elementsExpected).toBe(2);
    expect(seen.map((element) => element.filePath).sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(seen.find((element) => element.filePath === "src/a.ts")?.content).toContain("export function a");
    expect(seen.find((element) => element.filePath === "src/b.ts")?.content).toBe("");
    expect(JSON.stringify(result)).not.toContain("TOKEN=outside");
  });
});

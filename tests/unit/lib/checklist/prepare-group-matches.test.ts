// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import type { OpengrepMatch } from "@/lib/checklist/opengrep/run";
import { groupMatches } from "@/lib/checklist/run/prepare";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

function match(ruleId: string, path: string): OpengrepMatch {
  return { ruleId, path, startLine: 1, startCol: 1, endLine: 1, endCol: 2, lines: "", metavars: {} };
}

describe("groupMatches", () => {
  it("groups only walker files before any snippet reads, even for a rule with mixed results", () => {
    const first = match("inventory", "src/a.ts");
    const second = match("inventory", "src/b.ts");
    const matches = [
      first,
      match("inventory", "src/skipped.ts"),
      match("violation", "../outside.ts"),
      match("violation", "/src/a.ts"),
      second,
    ];

    expect(groupMatches(matches, new Set(["src/a.ts", "src/b.ts"]))).toEqual(
      new Map([["inventory", [first, second]]])
    );
    expect(groupMatches(matches, new Set())).toEqual(new Map());
  });

  it("drops a walker name that would resolve to a different, unlisted file", () => {
    const name = "src\\ignored.ts";
    expect(groupMatches([match("inventory", name)], new Set([name]))).toEqual(new Map());
  });
});

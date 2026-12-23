import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const SRC = resolve(__dirname, "../../src");

function grep(pattern: string): string[] {
  try {
    const out = execFileSync(
      "grep",
      ["-rnE", "--include=*.ts", "--include=*.tsx", pattern, SRC],
      { encoding: "utf8" }
    );
    return out.split("\n").filter(Boolean);
  } catch {
    // grep exits 1 (no matches) → empty
    return [];
  }
}

// Regression guard: the open-coded "does this engine use an
// Anthropic key" predicate (`engine === "claude_api" || engine === "claude_sdk"`)
// and its CLI twin must go through isAnthropicKeyEngine / isCliEngine. The only
// allowed home for the literal comparison is engine-helpers.ts (the definition).
describe("no open-coded paired engine predicates", () => {
  it("has no `claude_api || claude_sdk` paired check outside engine-helpers / generated", () => {
    const hits = grep('=== "claude_api" \\|\\| .*=== "claude_sdk"')
      .concat(grep('=== "claude_sdk" \\|\\| .*=== "claude_api"'))
      .filter((l) => !l.includes("/generated/"))
      .filter((l) => !l.includes("/engine-helpers.ts"));
    expect(hits).toEqual([]);
  });

  it("has no `claude_cli || codex_cli` paired check outside engine-helpers / generated", () => {
    const hits = grep('=== "claude_cli" \\|\\| .*=== "codex_cli"')
      .concat(grep('=== "codex_cli" \\|\\| .*=== "claude_cli"'))
      .filter((l) => !l.includes("/generated/"))
      .filter((l) => !l.includes("/engine-helpers.ts"));
    expect(hits).toEqual([]);
  });
});

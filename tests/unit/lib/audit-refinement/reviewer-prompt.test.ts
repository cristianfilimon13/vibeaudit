import { describe, expect, it } from "vitest";

import {
  PROMPT_VERSION,
  buildSingleReviewerUserPrompt,
} from "@/lib/audit/refinement/reviewer/prompt";
import { buildFinding } from "./test-helpers";

describe("reviewer prompt helpers", () => {
  it("does not include projectContext in the single-reviewer prompt", () => {
    const prompt = buildSingleReviewerUserPrompt(buildFinding(), "snippet");

    expect(PROMPT_VERSION).toBe("v4");
    expect(prompt).not.toContain("projectContext");
    expect(prompt).toContain('"snippet": "snippet"');
  });
});

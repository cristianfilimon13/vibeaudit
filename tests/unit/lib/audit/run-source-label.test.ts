import { describe, expect, it } from "vitest";

import { runSourceLabel } from "@/lib/audit/run-source-label";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

describe("runSourceLabel", () => {
  it("is the branch and 7 characters of the commit", () => {
    expect(runSourceLabel({ branch: "fix/auth", headSha: HEAD_SHA, offMain: true })).toBe(
      "fix/auth@0123456"
    );
    expect(runSourceLabel({ branch: "main", headSha: HEAD_SHA, offMain: false })).toBe(
      "main@0123456"
    );
  });

  it("is only the branch while a run off the main branch has no commit yet", () => {
    expect(runSourceLabel({ branch: "fix/auth", headSha: null, offMain: true })).toBe("fix/auth");
  });

  // A plain folder has no commit, and an old run has no branch.
  it.each([
    { branch: "main", headSha: null, offMain: false },
    { branch: null, headSha: HEAD_SHA },
    { branch: null, headSha: null },
    {},
  ])("is null for %o", (run) => {
    expect(runSourceLabel(run)).toBeNull();
  });
});

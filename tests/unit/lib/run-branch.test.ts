import { describe, expect, it } from "vitest";

import { branchOfRun, missingBranchMessage } from "@/lib/audit/run-branch";

describe("branchOfRun", () => {
  it("is the branch the run audited", () => {
    expect(branchOfRun({ branch: "release/2" }, { branch: "main" })).toBe("release/2");
  });

  it("is the project's branch when an old run stored none", () => {
    expect(branchOfRun({ branch: null }, { branch: "main" })).toBe("main");
  });
});

describe("missingBranchMessage", () => {
  it("points to the project's branch when the run's own branch is gone", () => {
    expect(missingBranchMessage("fix/auth", "main")).toBe(
      'Branch "fix/auth" no longer exists. Run an audit on "main".'
    );
  });

  it("points to the settings when the project's branch is the one that is gone", () => {
    expect(missingBranchMessage("main", "main")).toBe(
      'Branch "main" no longer exists. Choose another branch in Project Settings, then run an audit.'
    );
  });
});

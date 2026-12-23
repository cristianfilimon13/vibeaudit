/**
 * Tests create throwaway git repos. A git hook (husky pre-commit) can run this
 * suite with the outer repo's local git variables set, e.g. GIT_INDEX_FILE for
 * a commit made through a private index. Inherited, they point git in a temp
 * repo at the outer repo's index ("invalid object … Error building trees"),
 * and `git add` in a test writes into that index. tests/setup.ts clears them.
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { REPO_LOCAL_GIT_ENV_VARS } from "../git-env";

// The variables git itself clears when it moves into another repo.
const gitLocalEnvVars = execFileSync("git", ["rev-parse", "--local-env-vars"], {
  encoding: "utf-8",
})
  .split("\n")
  .filter(Boolean);

describe("test env: repo-local git variables", () => {
  // A newer git can add a variable; the setup must clear it too.
  it("the setup clears every variable this git lists", () => {
    expect(REPO_LOCAL_GIT_ENV_VARS).toEqual(expect.arrayContaining(gitLocalEnvVars));
  });

  it("leaves none of them set in the test process", () => {
    const set = gitLocalEnvVars.filter((name) => process.env[name] !== undefined);
    expect(set).toEqual([]);
  });
});

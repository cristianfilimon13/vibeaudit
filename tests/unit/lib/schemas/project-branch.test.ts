import { describe, expect, it } from "vitest";
import { projectCreateSchema, projectUpdateSchema } from "@/lib/schemas/project";

function parseBranch(branch: string) {
  return projectCreateSchema.safeParse({
    name: "Project",
    repoPath: "/safe/repo",
    branch,
  });
}

function parseBranchEdit(branch: string) {
  return projectUpdateSchema.safeParse({ branch });
}

describe("project branch schema hardening", () => {
  it("rejects branches that start with a dash", () => {
    expect(parseBranch("-x").success).toBe(false);
  });

  it("rejects parent traversal segments", () => {
    expect(parseBranch("a/../b").success).toBe(false);
  });

  it("rejects branches that start with a slash", () => {
    expect(parseBranch("/x").success).toBe(false);
  });

  it("accepts safe branch names", () => {
    expect(parseBranch("main").success).toBe(true);
    expect(parseBranch("feature/x").success).toBe(true);
    expect(parseBranch("release-1.2").success).toBe(true);
  });

  // Create and edit have a schema each for the branch. Both follow git.
  describe.each([
    { schema: "create", parse: parseBranch },
    { schema: "edit", parse: parseBranchEdit },
  ])("git ref rules on $schema", ({ parse }) => {
    it.each(["HEAD", "a//b", "a.lock", "a/b.lock", "a.lock/b", "a/", "a.", "a/.b", ".a"])(
      "rejects %s",
      (branch) => {
        const result = parse(branch);
        expect(result.success).toBe(false);
        expect(result.error?.issues.map((issue) => issue.path)).toEqual([["branch"]]);
      }
    );

    it.each(["feature/x", "release-1.2", "a.b/c", "a.locked", "lock"])(
      "accepts %s",
      (branch) => {
        expect(parse(branch).success).toBe(true);
      }
    );
  });
});

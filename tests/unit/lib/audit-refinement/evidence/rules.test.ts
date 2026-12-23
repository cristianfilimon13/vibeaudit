import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { absenceClaimDetectRule } from "@/lib/audit/refinement/rules/evidence/absence-claim-detect";
import { ciExistsRule } from "@/lib/audit/refinement/rules/evidence/ci-exists";
import { lineContainsSignalRule } from "@/lib/audit/refinement/rules/evidence/line-contains-signal";
import { lineExistsRule } from "@/lib/audit/refinement/rules/evidence/line-exists";
import { pathExistsRule } from "@/lib/audit/refinement/rules/evidence/path-exists";
import { repoRootFileExistsRule } from "@/lib/audit/refinement/rules/evidence/repo-root-file-exists";
import { buildContext, buildFinding } from "../test-helpers";

const tempDirs: string[] = [];

describe("evidence refinement rules", () => {
  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map(async (dir) => {
        const { rm } = await import("node:fs/promises");
        await rm(dir, { recursive: true, force: true });
      })
    );
  });

  it("marks absence claims without contradicting them", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({
          title: "Missing README",
          description: "No README.md was found at the project root.",
          filePath: "README.md",
        }),
      ],
    });

    const outcome = await absenceClaimDetectRule.run(ctx);

    expect(outcome.findingsTouched).toBe(1);
    expect(ctx.findings[0]?.sourceMetadata?.pathStatus).toBe("absence_claim");
    expect(ctx.telemetry.findingsAbsenceClaim).toBe(1);
  });

  it("does not treat a path omitted during redaction as a missing file", async () => {
    const finding = buildFinding({
      filePath: null, redactionApplied: true, sourceMetadata: { pathRedacted: true },
    });
    const ctx = buildContext({ findings: [finding] });
    expect((await pathExistsRule.run(ctx)).findingsTouched).toBe(0);
    expect(finding.visibleInReport).toBe(true);
  });

  it("hides findings whose claimed path does not exist", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-"));
    tempDirs.push(repoPath);

    const ctx = buildContext({
      repoPath,
      findings: [buildFinding({ filePath: "src/missing.ts" })],
    });

    const outcome = await pathExistsRule.run(ctx);

    expect(outcome.findingsTouched).toBe(1);
    expect(ctx.findings[0]?.qualityStatus).toBe("CONTRADICTED");
    expect(ctx.findings[0]?.visibleInReport).toBe(false);
    expect(ctx.findings[0]?.sourceMetadata?.evidenceChecks).toContain("missing_file");
  });

  // REGRESSION (C5): substring "ci" used to match "code", "specific", "decision"
  // and silently hide legitimate findings. Word-boundary regex must skip them.
  it("ci_exists ignores findings whose text just happens to contain 'ci' as substring", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-"));
    tempDirs.push(repoPath);
    // Real CI directory present — would have triggered the false positive.
    await writeFile(
      path.join(repoPath, ".gitlab-ci.yml"),
      "stages: [test]\n"
    );

    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({
          title: "API key exposed in source code",
          description: "A specific decision to commit secrets should be reverted.",
        }),
      ],
    });

    await ciExistsRule.run(ctx);

    // Finding contains "code", "specific", "decision" — all substring matches
    // under the old logic. Must stay untouched now.
    expect(ctx.findings[0]?.qualityStatus).toBeNull();
    expect(ctx.findings[0]?.visibleInReport).toBe(true);
  });

  it("ci_exists CONTRADICTS absence claims when CI actually exists", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-"));
    tempDirs.push(repoPath);
    await writeFile(
      path.join(repoPath, ".gitlab-ci.yml"),
      "stages: [test]\n"
    );

    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({
          title: "No CI workflow configured",
          description: "Pipeline is missing — repo lacks CI.",
          // Simulating absence_claim_detect having run earlier in the phase.
          sourceMetadata: { pathStatus: "absence_claim" },
        }),
      ],
    });

    await ciExistsRule.run(ctx);

    expect(ctx.findings[0]?.qualityStatus).toBe("CONTRADICTED");
    expect(ctx.findings[0]?.visibleInReport).toBe(false);
  });

  // REGRESSION (M1): repo_root_file_exists previously marked findings WEAK
  // when the file EXISTED — opposite of intent.
  it("repo_root_file_exists CONTRADICTS only when claim says missing but file exists", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-"));
    tempDirs.push(repoPath);
    await writeFile(path.join(repoPath, "README.md"), "# Project\n");

    // Legitimate finding mentioning README — without absence claim, no action.
    const ctxNoClaim = buildContext({
      repoPath,
      findings: [
        buildFinding({
          title: "README.md should document deployment",
          description: "Deployment instructions are not in README.md",
          filePath: null,
        }),
      ],
    });
    await repoRootFileExistsRule.run(ctxNoClaim);
    expect(ctxNoClaim.findings[0]?.qualityStatus).toBeNull();
    expect(ctxNoClaim.findings[0]?.visibleInReport).toBe(true);

    // Absence claim AND file exists → contradicted.
    const ctxWithClaim = buildContext({
      repoPath,
      findings: [
        buildFinding({
          title: "README.md missing",
          description: "No README.md at project root.",
          filePath: null,
          sourceMetadata: { pathStatus: "absence_claim" },
        }),
      ],
    });
    await repoRootFileExistsRule.run(ctxWithClaim);
    expect(ctxWithClaim.findings[0]?.qualityStatus).toBe("CONTRADICTED");
    expect(ctxWithClaim.findings[0]?.visibleInReport).toBe(false);
  });

  it("records path evidence when the file exists", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-"));
    tempDirs.push(repoPath);
    await writeFile(path.join(repoPath, "README.md"), "# Hello\n");

    const ctx = buildContext({
      repoPath,
      findings: [buildFinding({ filePath: "README.md", lineNumber: 1 })],
    });

    const outcome = await pathExistsRule.run(ctx);

    expect(outcome.findingsTouched).toBe(0);
    expect(ctx.findings[0]?.qualityStatus).toBeNull();
    expect(ctx.findings[0]?.sourceMetadata?.evidenceChecks).toContain("path_exists");
  });

  it("path_exists keeps a model path with a leading slash relative to the repository", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-"));
    tempDirs.push(repoPath);
    await mkdir(path.join(repoPath, "src"));
    await writeFile(path.join(repoPath, "src", "a.ts"), "export const a = 1;\n");

    const ctx = buildContext({
      repoPath,
      findings: [buildFinding({ filePath: "/src/a.ts" })],
    });

    const outcome = await pathExistsRule.run(ctx);

    expect(outcome.findingsTouched).toBe(0);
    expect(ctx.findings[0]?.qualityStatus).toBeNull();
    expect(ctx.findings[0]?.sourceMetadata?.evidenceChecks).toEqual(["path_exists"]);
  });

  describe("model paths that leave the repository", () => {
    // The repository sits one level below `parent`, so `../` and a committed
    // symlink can both reach a real file that lives outside it.
    async function makeRepoWithOutsideFile(outsideContent: string) {
      const parent = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-escape-"));
      tempDirs.push(parent);
      const repoPath = path.join(parent, "repo");
      await mkdir(path.join(repoPath, "src"), { recursive: true });
      const outsideFile = path.join(parent, "x");
      await writeFile(outsideFile, outsideContent);
      return { repoPath, outsideFile };
    }

    it("path_exists marks a ../ path as missing_file even when the target exists", async () => {
      const { repoPath } = await makeRepoWithOutsideFile("outside\n");
      const ctx = buildContext({
        repoPath,
        findings: [buildFinding({ filePath: "../x" })],
      });

      const outcome = await pathExistsRule.run(ctx);

      expect(outcome.findingsTouched).toBe(1);
      expect(ctx.findings[0]?.qualityStatus).toBe("CONTRADICTED");
      expect(ctx.findings[0]?.visibleInReport).toBe(false);
      expect(ctx.findings[0]?.qualityReasons).toEqual(["evidence.missing_file"]);
      expect(ctx.findings[0]?.sourceMetadata?.evidenceChecks).toEqual(["missing_file"]);
    });

    it("path_exists marks a symlink that resolves outside the repository as missing_file", async () => {
      const { repoPath, outsideFile } = await makeRepoWithOutsideFile("outside\n");
      await symlink(outsideFile, path.join(repoPath, "src", "leak.ts"));
      const ctx = buildContext({
        repoPath,
        findings: [buildFinding({ filePath: "src/leak.ts" })],
      });

      const outcome = await pathExistsRule.run(ctx);

      expect(outcome.findingsTouched).toBe(1);
      expect(ctx.findings[0]?.qualityStatus).toBe("CONTRADICTED");
      expect(ctx.findings[0]?.sourceMetadata?.evidenceChecks).toEqual(["missing_file"]);
    });

    it("line_exists skips a finding whose file is a symlink to outside the repository", async () => {
      // Two lines outside: a read would mark line 50 out of range.
      const { repoPath, outsideFile } = await makeRepoWithOutsideFile("alpha\nbeta\n");
      await symlink(outsideFile, path.join(repoPath, "src", "leak.ts"));
      const ctx = buildContext({
        repoPath,
        findings: [buildFinding({ filePath: "src/leak.ts", lineNumber: 50 })],
      });

      const outcome = await lineExistsRule.run(ctx);

      expect(outcome.findingsTouched).toBe(0);
      expect(ctx.findings[0]?.qualityStatus).toBeNull();
      expect(ctx.findings[0]?.visibleInReport).toBe(true);
      expect(ctx.findings[0]?.sourceMetadata).toBeNull();
    });

    it("line_contains_signal skips a finding whose file is a symlink to outside the repository", async () => {
      // No token of the finding is in the outside file: a read would mark it weak.
      const { repoPath, outsideFile } = await makeRepoWithOutsideFile("alpha\nbeta\n");
      await symlink(outsideFile, path.join(repoPath, "src", "leak.ts"));
      const ctx = buildContext({
        repoPath,
        findings: [
          buildFinding({
            filePath: "src/leak.ts",
            lineNumber: 1,
            title: "Unvalidated redirect target",
            description: "Redirect target comes from the query string.",
          }),
        ],
      });

      const outcome = await lineContainsSignalRule.run(ctx);

      expect(outcome.findingsTouched).toBe(0);
      expect(ctx.findings[0]?.qualityStatus).toBeNull();
      expect(ctx.findings[0]?.visibleInReport).toBe(true);
      expect(ctx.findings[0]?.sourceMetadata).toBeNull();
    });

    it("ci_exists does not count a CI file that is a symlink to outside the repository", async () => {
      const { repoPath, outsideFile } = await makeRepoWithOutsideFile("stages: [test]\n");
      await symlink(outsideFile, path.join(repoPath, ".gitlab-ci.yml"));
      const ctx = buildContext({
        repoPath,
        findings: [
          buildFinding({
            title: "No CI workflow configured",
            description: "Pipeline is missing — repo lacks CI.",
            sourceMetadata: { pathStatus: "absence_claim" },
          }),
        ],
      });

      const outcome = await ciExistsRule.run(ctx);

      expect(outcome.findingsTouched).toBe(0);
      expect(ctx.findings[0]?.qualityStatus).toBeNull();
      expect(ctx.findings[0]?.visibleInReport).toBe(true);
    });

    it("repo_root_file_exists counts a root file that is a symlink to outside the repository as missing", async () => {
      const { repoPath, outsideFile } = await makeRepoWithOutsideFile("# Outside\n");
      await symlink(outsideFile, path.join(repoPath, "README.md"));
      const ctx = buildContext({
        repoPath,
        findings: [
          buildFinding({
            title: "README.md missing",
            description: "No README.md at project root.",
            filePath: null,
            sourceMetadata: { pathStatus: "absence_claim" },
          }),
        ],
      });

      const outcome = await repoRootFileExistsRule.run(ctx);

      expect(outcome.findingsTouched).toBe(0);
      expect(ctx.findings[0]?.qualityStatus).toBeNull();
      expect(ctx.findings[0]?.sourceMetadata?.evidenceChecks).toEqual([
        "root_file_missing:README.md",
      ]);
    });
  });
});

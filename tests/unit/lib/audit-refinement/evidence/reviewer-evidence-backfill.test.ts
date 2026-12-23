import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// A pass-through spy: the real redaction runs, the test counts the calls.
const { redactSecretsSpy } = vi.hoisted(() => ({ redactSecretsSpy: vi.fn() }));
vi.mock("@/lib/audit/secret-redaction", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit/secret-redaction")>();
  redactSecretsSpy.mockImplementation(actual.redactSecrets);
  return { ...actual, redactSecrets: redactSecretsSpy };
});

import { reviewerEvidenceBackfillRule } from "@/lib/audit/refinement/rules/evidence/reviewer-evidence-backfill";
import { buildContext, buildFinding } from "../test-helpers";

const tempDirs: string[] = [];

async function makeRepo() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "reviewer-evidence-"));
  tempDirs.push(dir);
  return dir;
}

describe("reviewerEvidenceBackfillRule", () => {
  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("leaves a finding with a real codeSnippet completely untouched", async () => {
    const ctx = buildContext({
      findings: [buildFinding({ codeSnippet: "const leaked = true;" })],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(outcome.findingsTouched).toBe(0);
    expect(ctx.findings[0]?.reviewerEvidence).toBeNull();
    expect(ctx.findings[0]?.reviewerEvidenceSource).toBeNull();
    expect(ctx.findings[0]?.sourceMetadata).toBeNull();
  });

  it("never touches a finding already CONTRADICTED by an earlier evidence rule", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({
          codeSnippet: null,
          qualityStatus: "CONTRADICTED",
          visibleInReport: false,
        }),
      ],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(outcome.findingsTouched).toBe(0);
    expect(ctx.findings[0]?.reviewerEvidenceSource).toBeNull();
  });

  it("skips absence claims from the reviewer even when a codeSnippet is present", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({
          codeSnippet: "some snippet",
          sourceMetadata: { pathStatus: "absence_claim" },
        }),
      ],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(outcome.findingsTouched).toBe(1);
    expect(ctx.findings[0]?.reviewerEvidenceSource).toBe("skip_absence_claim");
    expect(ctx.findings[0]?.qualityReasons).toContain(
      "reviewer.skipped_absence_claim"
    );
  });

  it("backfills a line-precise window and redacts secrets in it", async () => {
    const repoPath = await makeRepo();
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    lines[9] = "const key = 'sk-abcdefghijklmnop';"; // line 10
    await writeFile(path.join(repoPath, "src.ts"), lines.join("\n"));

    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({
          codeSnippet: null,
          filePath: "src.ts",
          lineNumber: 10,
          sourceMetadata: null,
        }),
      ],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(outcome.findingsTouched).toBe(1);
    expect(ctx.findings[0]?.reviewerEvidenceSource).toBe("line_backfill");
    const evidence = ctx.findings[0]?.reviewerEvidence ?? "";
    expect(evidence).toContain("line 6"); // within the ±5 window
    expect(evidence).toContain("line 15");
    expect(evidence).not.toContain("line 1\n"); // outside the window
    expect(evidence).not.toContain("sk-abcdefghijklmnop");
    expect(evidence).toContain("sk-***REDACTED***");
    expect(ctx.findings[0]?.sourceMetadata?.evidenceChecks).toContain(
      "reviewer_evidence_line_backfill"
    );
  });

  it("backfills the whole file when there is a path but no line number, truncated at the char limit", async () => {
    const repoPath = await makeRepo();
    const big = "x".repeat(5000);
    await writeFile(path.join(repoPath, "big.ts"), big);

    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({
          codeSnippet: null,
          filePath: "big.ts",
          lineNumber: null,
        }),
      ],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(outcome.findingsTouched).toBe(1);
    expect(ctx.findings[0]?.reviewerEvidenceSource).toBe("file_backfill");
    expect(ctx.findings[0]?.reviewerEvidence).toHaveLength(4000);
  });

  it("redacts secrets in a whole-file backfill", async () => {
    const repoPath = await makeRepo();
    await writeFile(
      path.join(repoPath, "config.ts"),
      "export const API_TOKEN=abcdef123456;\n"
    );

    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({ codeSnippet: null, filePath: "config.ts", lineNumber: null }),
      ],
    });

    await reviewerEvidenceBackfillRule.run(ctx);

    expect(ctx.findings[0]?.reviewerEvidence).not.toContain("abcdef123456");
    expect(ctx.findings[0]?.reviewerEvidence).toContain("***REDACTED***");
  });

  it("marks skip_no_evidence when there is no filePath at all", async () => {
    const ctx = buildContext({
      findings: [buildFinding({ codeSnippet: null, filePath: null, lineNumber: null })],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(outcome.findingsTouched).toBe(1);
    expect(ctx.findings[0]?.reviewerEvidenceSource).toBe("skip_no_evidence");
    expect(ctx.findings[0]?.qualityReasons).toContain("reviewer.skipped_no_evidence");
    expect(ctx.findings[0]?.reviewerEvidence).toBeNull();
  });

  it("marks skip_no_evidence when the claimed file does not exist on disk", async () => {
    const repoPath = await makeRepo();
    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({ codeSnippet: null, filePath: "does-not-exist.ts", lineNumber: 3 }),
      ],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(ctx.findings[0]?.reviewerEvidenceSource).toBe("skip_no_evidence");
    expect(outcome.findingsTouched).toBe(1);
  });

  it("marks skip_no_evidence for a file over the safe-read size cap", async () => {
    const repoPath = await makeRepo();
    await writeFile(path.join(repoPath, "huge.ts"), "x".repeat(3 * 1024 * 1024));

    const ctx = buildContext({
      repoPath,
      findings: [buildFinding({ codeSnippet: null, filePath: "huge.ts", lineNumber: null })],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(ctx.findings[0]?.reviewerEvidenceSource).toBe("skip_no_evidence");
    expect(outcome.findingsTouched).toBe(1);
  });

  it("marks skip_no_evidence for binary content", async () => {
    const repoPath = await makeRepo();
    await writeFile(path.join(repoPath, "img.png"), Buffer.from([0, 1, 2, 3, 0, 4]));

    const ctx = buildContext({
      repoPath,
      findings: [buildFinding({ codeSnippet: null, filePath: "img.png", lineNumber: null })],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(ctx.findings[0]?.reviewerEvidenceSource).toBe("skip_no_evidence");
    expect(outcome.findingsTouched).toBe(1);
  });

  it("marks skip_no_evidence for a path that escapes the repo", async () => {
    const repoPath = await makeRepo();
    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({ codeSnippet: null, filePath: "../../etc/passwd", lineNumber: null }),
      ],
    });

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(ctx.findings[0]?.reviewerEvidenceSource).toBe("skip_no_evidence");
    expect(outcome.findingsTouched).toBe(1);
  });

  it("redacts a shared file once and cuts each finding's window from the redacted lines", async () => {
    const repoPath = await makeRepo();
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    lines[9] = "const key = 'sk-abcdefghijklmnop';"; // line 10
    lines[29] = "DB_PASSWORD=hunter2xyzzy"; // line 30
    await writeFile(path.join(repoPath, "shared.ts"), lines.join("\n"));

    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({ id: "f-1", codeSnippet: null, filePath: "shared.ts", lineNumber: 10 }),
        buildFinding({ id: "f-2", codeSnippet: null, filePath: "shared.ts", lineNumber: 30 }),
        buildFinding({ id: "f-3", codeSnippet: null, filePath: "shared.ts", lineNumber: null }),
      ],
    });
    redactSecretsSpy.mockClear();

    const outcome = await reviewerEvidenceBackfillRule.run(ctx);

    expect(outcome.findingsTouched).toBe(3);
    expect(redactSecretsSpy).toHaveBeenCalledTimes(1);

    // Same ±5 windows as a per-finding read, with the secrets masked.
    const expectedFirst = [...lines.slice(4, 15)];
    expectedFirst[5] = "const key = 'sk-***REDACTED***';";
    expect(ctx.findings[0]?.reviewerEvidence).toBe(expectedFirst.join("\n"));
    const expectedSecond = [...lines.slice(24, 35)];
    expectedSecond[5] = "DB_PASSWORD=***REDACTED***";
    expect(ctx.findings[1]?.reviewerEvidence).toBe(expectedSecond.join("\n"));

    const whole = ctx.findings[2]?.reviewerEvidence ?? "";
    expect(whole.split("\n")).toHaveLength(40);
    expect(whole).not.toContain("sk-abcdefghijklmnop");
    expect(whole).not.toContain("hunter2xyzzy");
  });

  it("starts each rule run with an empty redaction cache", async () => {
    const repoPath = await makeRepo();
    await writeFile(path.join(repoPath, "a.ts"), "line 1\nline 2\nline 3");
    const finding = () => buildFinding({ codeSnippet: null, filePath: "a.ts", lineNumber: 2 });
    redactSecretsSpy.mockClear();

    await reviewerEvidenceBackfillRule.run(buildContext({ repoPath, findings: [finding()] }));
    await reviewerEvidenceBackfillRule.run(buildContext({ repoPath, findings: [finding()] }));

    expect(redactSecretsSpy).toHaveBeenCalledTimes(2);
  });
});

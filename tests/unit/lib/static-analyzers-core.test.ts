import { mkdir, mkdtemp, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { AuditDomain, FindingSeverity } from "@/generated/prisma";
import {
  createStaticFindingFingerprint,
  renderStaticAnalyzerEvidence,
  safeReadJson,
  safeReadText,
  type StaticAnalyzerFinding,
  type StaticAnalyzerReport,
} from "@/lib/audit/static-analyzers";
import { describe, expect, it } from "vitest";

function makeFinding(
  overrides: Partial<StaticAnalyzerFinding> = {}
): StaticAnalyzerFinding {
  const withoutFingerprint = {
    analyzerId: "test-analyzer",
    analyzerVersion: "1",
    ruleId: "test-rule",
    domain: AuditDomain.SECURITY,
    severity: FindingSeverity.MEDIUM,
    category: "Static test",
    title: "Unsafe configuration",
    description: "The configuration is unsafe.",
    filePath: "package.json",
    lineNumber: 3,
    codeSnippet: "\"private\": false",
    suggestion: "Make the package private.",
    confidence: "high" as const,
    evidence: ["package.json declares private=false"],
    raw: { key: "value" },
    ...overrides,
  };

  return {
    ...withoutFingerprint,
    fingerprint:
      overrides.fingerprint ?? createStaticFindingFingerprint(withoutFingerprint),
  };
}

describe("static analyzer core helpers", () => {
  it("safeReadText blocks traversal outside the repository", async () => {
    const parent = await mkdtemp(join(tmpdir(), "vibeaudit-static-core-"));
    const repo = join(parent, "repo");
    await mkdir(repo);
    await writeFile(join(parent, "secret.txt"), "nope");

    await expect(safeReadText(repo, "../secret.txt")).resolves.toMatchObject({
      ok: false,
      code: "outside_repo",
    });
  });

  it("safeReadText rejects oversized files before reading them", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vibeaudit-static-large-"));
    await writeFile(join(repo, "large.txt"), "0123456789");

    await expect(
      safeReadText(repo, "large.txt", { maxBytes: 4 })
    ).resolves.toMatchObject({
      ok: false,
      code: "too_large",
    });
  });

  it("safeReadJson reports malformed JSON without throwing", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vibeaudit-static-json-"));
    await writeFile(join(repo, "package.json"), "{ nope");

    await expect(safeReadJson(repo, "package.json")).resolves.toMatchObject({
      ok: false,
      code: "invalid_json",
    });
  });

  it("creates stable fingerprints that change when evidence changes", () => {
    const first = makeFinding();
    const same = makeFinding();
    const changed = makeFinding({
      evidence: ["package.json declares a different value"],
    });

    expect(first.fingerprint).toBe(same.fingerprint);
    expect(first.fingerprint).not.toBe(changed.fingerprint);
  });

  it("renders domain-filtered analyzer evidence with a hard character cap", () => {
    const securityFinding = makeFinding({
      title: "Security evidence",
      evidence: ["A".repeat(1_000)],
    });
    const testingFinding = makeFinding({
      domain: AuditDomain.TESTING,
      title: "Testing evidence",
      evidence: ["This should not render for security."],
    });
    const report: StaticAnalyzerReport = {
      findings: [securityFinding, testingFinding],
      diagnostics: [],
      results: [],
    };

    const rendered = renderStaticAnalyzerEvidence(report, AuditDomain.SECURITY, {
      maxChars: 420,
    });

    expect(rendered).toContain("Static Analyzer Evidence");
    expect(rendered).toContain("Security evidence");
    expect(rendered).not.toContain("Testing evidence");
    expect(rendered.length).toBeLessThanOrEqual(420);
  });
});

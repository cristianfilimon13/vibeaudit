import { AuditDomain, FindingSeverity } from "@/generated/prisma";
import {
  type StaticAnalyzerDefinition,
  type StaticAnalyzerDiagnostic,
  type StaticAnalyzerFinding,
} from "./types";
import { safeListFiles, safeReadText } from "./safe-read";
import {
  createAnalyzerFinding,
  finalizeAnalyzerResult,
  getStringRecord,
  readJsonObject,
} from "./utils";

type Gate = "lint" | "test" | "typecheck" | "build";

const REQUIRED_GATES: Gate[] = ["lint", "test", "typecheck", "build"];

export const ciGateAnalyzer: StaticAnalyzerDefinition = {
  id: "ci-gates.readonly",
  version: "1",
  name: "CI gate analyzer",
  domains: [AuditDomain.DEVOPS, AuditDomain.TESTING, AuditDomain.CODE_QUALITY],
  async analyze(context) {
    const files = new Set(await safeListFiles(context.repoPath));
    const workflowPaths = [...files].filter(
      (path) =>
        /^\.github\/workflows\/.+\.ya?ml$/.test(path) || path === ".gitlab-ci.yml"
    );
    const packageJson = await readJsonObject(context.repoPath, "package.json");
    const scripts = packageJson.ok ? getStringRecord(packageJson.value, "scripts") : {};
    const findings: StaticAnalyzerFinding[] = [];
    const diagnostics: StaticAnalyzerDiagnostic[] = [];

    const workflowContents: Array<{ path: string; content: string }> = [];
    for (const path of workflowPaths) {
      const result = await safeReadText(context.repoPath, path);
      if (!result.ok) {
        diagnostics.push({
          level: "warn" as const,
          message: `Could not read CI workflow ${path}: ${result.message}`,
          filePath: path,
        });
        continue;
      }
      workflowContents.push({ path, content: result.content });
    }

    const workflowText = workflowContents.map((workflow) => workflow.content).join("\n");
    const detectedGates = detectGates(workflowText);
    const localGates = detectLocalGates(scripts);

    if (workflowContents.length === 0) {
      findings.push(
        finding({
          ruleId:
            localGates.length > 0 ? "ci.missing-with-local-gates" : "ci.missing",
          domain: AuditDomain.DEVOPS,
          severity: localGates.length > 0 ? FindingSeverity.INFO : FindingSeverity.MEDIUM,
          title:
            localGates.length > 0
              ? "Local quality scripts are not wired to CI"
              : "No CI workflow was found",
          description:
            "No GitHub Actions or GitLab CI configuration was found, so deterministic gates may not run before merge.",
          filePath: packageJson.ok ? "package.json" : undefined,
          suggestion:
            "Add a CI workflow that runs lint, tests, type checking, and build where applicable.",
          evidence:
            localGates.length > 0
              ? [`local gates: ${localGates.join(", ")}`]
              : ["No supported CI workflow files found."],
        })
      );
    } else {
      const missing = REQUIRED_GATES.filter((gate) => !detectedGates.includes(gate));
      if (missing.length > 0) {
        findings.push(
          finding({
            ruleId: "ci.gates.missing",
            domain: AuditDomain.DEVOPS,
            severity: FindingSeverity.MEDIUM,
            title: "CI workflow is missing common quality gates",
            description:
              "A CI workflow exists, but not all deterministic quality gates were detected in workflow commands.",
            filePath: workflowContents[0]?.path,
            suggestion:
              "Run lint, tests, type checking, and build in CI, or document why a gate does not apply.",
            evidence: missing.map((gate) => `missing gate: ${gate}`),
          })
        );
      }

      const softGates = workflowContents
        .filter((workflow) => /continue-on-error\s*:\s*true/.test(workflow.content))
        .map((workflow) => workflow.path);
      if (softGates.length > 0) {
        findings.push(
          finding({
            ruleId: "ci.continue-on-error",
            domain: AuditDomain.DEVOPS,
            severity: FindingSeverity.LOW,
            title: "CI workflow allows jobs to continue on errors",
            description:
              "continue-on-error weakens CI as a merge gate unless it is scoped to non-blocking experiments.",
            filePath: softGates[0],
            suggestion:
              "Remove continue-on-error from required gate jobs or isolate experimental checks from required CI.",
            evidence: softGates.map((path) => `${path}: continue-on-error=true`),
          })
        );
      }
    }

    return finalizeAnalyzerResult(ciGateAnalyzer, findings, diagnostics, {
      workflowCount: workflowContents.length,
      detectedGates,
      localGates,
    });
  },
};

function finding(
  input: Omit<
    StaticAnalyzerFinding,
    "analyzerId" | "analyzerVersion" | "category" | "confidence" | "fingerprint"
  >
): StaticAnalyzerFinding {
  return createAnalyzerFinding({
    ...input,
    analyzerId: ciGateAnalyzer.id,
    analyzerVersion: ciGateAnalyzer.version,
    category: "CI gates",
    confidence: "medium",
  });
}

function detectGates(content: string): Gate[] {
  const lower = content.toLowerCase();
  return REQUIRED_GATES.filter((gate) => {
    switch (gate) {
      case "lint":
        return /\b(lint|eslint)\b/.test(lower);
      case "test":
        return /\b(test|vitest|jest|playwright|pytest|go test|cargo test)\b/.test(lower);
      case "typecheck":
        return /\b(typecheck|tsc\s+--noemit|tsc\s+--no-emit|mypy|typedoc)\b/.test(
          lower
        );
      case "build":
        return /\b(build|next build|vite build|webpack)\b/.test(lower);
    }
  });
}

function detectLocalGates(scripts: Record<string, string>): Gate[] {
  const scriptText = Object.entries(scripts)
    .map(([name, value]) => `${name} ${value}`)
    .join("\n")
    .toLowerCase();
  return detectGates(scriptText);
}

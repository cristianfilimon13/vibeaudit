import { AuditDomain, FindingSeverity } from "@/generated/prisma";
import {
  type StaticAnalyzerDefinition,
  type StaticAnalyzerDiagnostic,
  type StaticAnalyzerFinding,
} from "./types";
import { safeReadJson, safeReadText } from "./safe-read";
import {
  createAnalyzerFinding,
  finalizeAnalyzerResult,
  getStringRecord,
  isRecord,
  readJsonObject,
} from "./utils";

const COVERAGE_SUMMARY_PATHS = [
  "coverage/coverage-summary.json",
  "coverage-summary.json",
];

const LCOV_PATHS = ["coverage/lcov.info", "lcov.info"];

const THRESHOLDS = {
  lines: 60,
  branches: 70,
  functions: 80,
};

type CoverageMetric = keyof typeof THRESHOLDS;

export const coverageAnalyzer: StaticAnalyzerDefinition = {
  id: "coverage-artifacts.readonly",
  version: "1",
  name: "Coverage artifact analyzer",
  domains: [AuditDomain.TESTING],
  async analyze(context) {
    const packageJson = await readJsonObject(context.repoPath, "package.json");
    const scripts = packageJson.ok ? getStringRecord(packageJson.value, "scripts") : {};
    const hasTestScript = Object.keys(scripts).some((name) => /test/i.test(name));
    const findings: StaticAnalyzerFinding[] = [];
    const diagnostics: StaticAnalyzerDiagnostic[] = [];

    const coverage =
      (await readFirstCoverageSummary(context.repoPath, diagnostics)) ??
      (await readFirstLcov(context.repoPath, diagnostics));

    if (!coverage) {
      findings.push(
        finding({
          ruleId: hasTestScript
            ? "coverage.artifacts.missing"
            : "coverage.tests-and-artifacts.missing",
          severity: hasTestScript ? FindingSeverity.INFO : FindingSeverity.MEDIUM,
          title: hasTestScript
            ? "Test script has no committed coverage artifact"
            : "No test script or coverage artifact was found",
          description: hasTestScript
            ? "A test script exists, but no supported coverage-summary.json or lcov.info artifact was found for deterministic coverage review."
            : "The project does not expose an obvious test script and has no supported coverage artifact for deterministic testing review.",
          filePath: packageJson.ok ? "package.json" : undefined,
          suggestion:
            "Generate coverage in CI and persist coverage-summary.json or lcov.info as an audit artifact.",
          evidence: hasTestScript
            ? ["test script exists", "coverage artifact missing"]
            : ["test script missing", "coverage artifact missing"],
        })
      );

      return finalizeAnalyzerResult(coverageAnalyzer, findings, diagnostics, {
        artifact: null,
        hasTestScript,
      });
    }

    for (const metric of Object.keys(THRESHOLDS) as CoverageMetric[]) {
      const pct = coverage[metric];
      if (pct === undefined || pct >= THRESHOLDS[metric]) continue;
      findings.push(
        finding({
          ruleId: `coverage.${metric}.below-threshold`,
          severity: pct < 40 ? FindingSeverity.HIGH : FindingSeverity.MEDIUM,
          title: `${capitalize(metric)} coverage is below the review threshold`,
          description:
            "Coverage artifacts show a metric below the deterministic threshold used for static test review.",
          filePath: coverage.path,
          suggestion:
            "Add focused tests around uncovered code paths or adjust the threshold only with an accepted risk.",
          evidence: [`${metric} coverage=${pct}%`, `threshold=${THRESHOLDS[metric]}%`],
        })
      );
    }

    return finalizeAnalyzerResult(coverageAnalyzer, findings, diagnostics, {
      artifact: coverage.path,
      metrics: coverage,
      hasTestScript,
    });
  },
};

function finding(
  input: Omit<
    StaticAnalyzerFinding,
    "analyzerId" | "analyzerVersion" | "domain" | "category" | "confidence" | "fingerprint"
  >
): StaticAnalyzerFinding {
  return createAnalyzerFinding({
    ...input,
    analyzerId: coverageAnalyzer.id,
    analyzerVersion: coverageAnalyzer.version,
    domain: AuditDomain.TESTING,
    category: "Coverage",
    confidence: "high",
  });
}

async function readCoverageSummary(
  repoPath: string,
  path: string,
  diagnostics: StaticAnalyzerDiagnostic[]
) {
  const result = await safeReadJson(repoPath, path);
  if (!result.ok || !isRecord(result.value) || !isRecord(result.value.total)) {
    if (!result.ok && result.code === "missing") return null;
    diagnostics.push({
      level: "warn",
      message: `Could not parse coverage summary at ${path}.`,
      filePath: path,
    });
    return null;
  }

  const total = result.value.total;
  return {
    path,
    lines: metricPct(total.lines),
    branches: metricPct(total.branches),
    functions: metricPct(total.functions),
  };
}

async function readLcov(
  repoPath: string,
  path: string,
  diagnostics: StaticAnalyzerDiagnostic[]
) {
  const result = await safeReadText(repoPath, path);
  if (!result.ok) {
    if (result.code === "missing") return null;
    diagnostics.push({
      level: "warn",
      message: `Could not read lcov artifact at ${path}: ${result.message}`,
      filePath: path,
    });
    return null;
  }

  const totals = {
    LF: sumMatches(result.content, /^LF:(\d+)$/gm),
    LH: sumMatches(result.content, /^LH:(\d+)$/gm),
    BRF: sumMatches(result.content, /^BRF:(\d+)$/gm),
    BRH: sumMatches(result.content, /^BRH:(\d+)$/gm),
    FNF: sumMatches(result.content, /^FNF:(\d+)$/gm),
    FNH: sumMatches(result.content, /^FNH:(\d+)$/gm),
  };

  return {
    path,
    lines: pct(totals.LH, totals.LF),
    branches: pct(totals.BRH, totals.BRF),
    functions: pct(totals.FNH, totals.FNF),
  };
}

async function readFirstCoverageSummary(
  repoPath: string,
  diagnostics: StaticAnalyzerDiagnostic[]
) {
  for (const path of COVERAGE_SUMMARY_PATHS) {
    const result = await readCoverageSummary(repoPath, path, diagnostics);
    if (result) return result;
  }
  return null;
}

async function readFirstLcov(
  repoPath: string,
  diagnostics: StaticAnalyzerDiagnostic[]
) {
  for (const path of LCOV_PATHS) {
    const result = await readLcov(repoPath, path, diagnostics);
    if (result) return result;
  }
  return null;
}

function metricPct(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.pct === "number" ? value.pct : undefined;
}

function sumMatches(content: string, pattern: RegExp): number {
  return [...content.matchAll(pattern)].reduce(
    (sum, match) => sum + Number(match[1] ?? 0),
    0
  );
}

function pct(hit: number, found: number): number | undefined {
  if (found === 0) return undefined;
  return Math.round((hit / found) * 10_000) / 100;
}

function capitalize(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

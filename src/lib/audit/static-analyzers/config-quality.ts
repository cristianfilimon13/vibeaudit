import { AuditDomain, FindingSeverity } from "@/generated/prisma";
import {
  emptyAnalyzerResult,
  type StaticAnalyzerDefinition,
  type StaticAnalyzerFinding,
} from "./types";
import { safeListFiles, safeReadText } from "./safe-read";
import {
  createAnalyzerFinding,
  finalizeAnalyzerResult,
  getStringRecord,
  isRecord,
  lineNumberFor,
  readJsonObject,
} from "./utils";

const ESLINT_CONFIGS = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  ".eslintrc",
  ".eslintrc.json",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.yml",
  ".eslintrc.yaml",
];

const NEXT_CONFIGS = [
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "next.config.cjs",
];

export const configQualityAnalyzer: StaticAnalyzerDefinition = {
  id: "config-quality.readonly",
  version: "1",
  name: "Project configuration quality analyzer",
  domains: [AuditDomain.CODE_QUALITY, AuditDomain.DEVOPS, AuditDomain.TESTING],
  async analyze(context) {
    const files = new Set(await safeListFiles(context.repoPath));
    const packageJson = await readJsonObject(context.repoPath, "package.json");
    if (!packageJson.ok && files.size === 0) {
      return emptyAnalyzerResult(configQualityAnalyzer, [
        {
          level: "info",
          message: "No repository files were readable; config analyzer skipped.",
        },
      ]);
    }

    const findings: StaticAnalyzerFinding[] = [];
    const scripts = packageJson.ok ? getStringRecord(packageJson.value, "scripts") : {};
    const hasSourceFiles = [...files].some((path) => /\.(ts|tsx|js|jsx)$/.test(path));

    if (hasSourceFiles && !ESLINT_CONFIGS.some((path) => files.has(path))) {
      findings.push(
        finding({
          ruleId: "config.eslint.missing",
          domain: AuditDomain.CODE_QUALITY,
          severity: FindingSeverity.LOW,
          title: "JavaScript or TypeScript project has no ESLint config",
          description:
            "Source files are present, but no supported ESLint configuration file was found.",
          suggestion:
            "Add an ESLint config and run it in CI so style and correctness issues are caught before review.",
          evidence: ["No ESLint config file found."],
        })
      );
    }

    if (files.has("tsconfig.json")) {
      const tsconfig = await readJsonObject(context.repoPath, "tsconfig.json");
      if (tsconfig.ok) {
        const compilerOptions = isRecord(tsconfig.value.compilerOptions)
          ? tsconfig.value.compilerOptions
          : {};
        if (compilerOptions.strict === false) {
          findings.push(
            finding({
              ruleId: "config.typescript.strict-disabled",
              domain: AuditDomain.CODE_QUALITY,
              severity: FindingSeverity.MEDIUM,
              title: "TypeScript strict mode is disabled",
              description:
                "Disabling strict mode reduces type coverage and allows nullability and inference issues into production code.",
              filePath: "tsconfig.json",
              lineNumber: lineNumberFor(tsconfig.content, "\"strict\""),
              suggestion:
                "Enable strict mode or document scoped exceptions with more specific compiler settings.",
              evidence: ["compilerOptions.strict=false"],
            })
          );
        }
      }
    } else if (hasSourceFiles && [...files].some((path) => /\.tsx?$/.test(path))) {
      findings.push(
        finding({
          ruleId: "config.typescript.missing",
          domain: AuditDomain.CODE_QUALITY,
          severity: FindingSeverity.LOW,
          title: "TypeScript files are present without tsconfig.json",
          description:
            "TypeScript source files need a committed tsconfig.json to make local and CI type checking consistent.",
          suggestion: "Commit a tsconfig.json and run type checking in CI.",
          evidence: ["Found TypeScript files but no tsconfig.json."],
        })
      );
    }

    for (const path of NEXT_CONFIGS.filter((candidate) => files.has(candidate))) {
      const config = await safeReadText(context.repoPath, path);
      if (!config.ok) continue;
      if (/ignoreDuringBuilds\s*:\s*true/.test(config.content)) {
        findings.push(
          finding({
            ruleId: "config.next.eslint-build-ignored",
            domain: AuditDomain.DEVOPS,
            severity: FindingSeverity.HIGH,
            title: "Next.js build ignores ESLint failures",
            description:
              "The Next.js build is configured to continue when ESLint reports errors, weakening the deploy gate.",
            filePath: path,
            lineNumber: lineNumberFor(config.content, "ignoreDuringBuilds"),
            suggestion:
              "Remove ignoreDuringBuilds or enforce linting as a required CI gate before deploy.",
            evidence: ["eslint.ignoreDuringBuilds=true"],
          })
        );
      }
    }

    if (packageJson.ok) {
      const missingScripts = expectedScripts(scripts);
      if (missingScripts.length > 0) {
        findings.push(
          finding({
            ruleId: "config.package-scripts.missing",
            domain: AuditDomain.CODE_QUALITY,
            severity: FindingSeverity.LOW,
            title: "package.json is missing common quality scripts",
            description:
              "Standard scripts make quality gates discoverable and easier to wire into CI.",
            filePath: "package.json",
            suggestion:
              "Add explicit scripts for linting, testing, type checking, and building where they apply.",
            evidence: missingScripts.map((script) => `missing script: ${script}`),
          })
        );
      }
    }

    return finalizeAnalyzerResult(configQualityAnalyzer, findings, [], {
      hasPackageJson: packageJson.ok,
      sourceFileCount: [...files].filter((path) => /\.(ts|tsx|js|jsx)$/.test(path))
        .length,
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
    analyzerId: configQualityAnalyzer.id,
    analyzerVersion: configQualityAnalyzer.version,
    category: "Configuration quality",
    confidence: "high",
  });
}

function expectedScripts(scripts: Record<string, string>): string[] {
  const checks = [
    ["lint", /lint/i],
    ["test", /test/i],
    ["typecheck", /(typecheck|tsc)/i],
    ["build", /build/i],
  ] as const;

  return checks
    .filter(([, pattern]) => !Object.keys(scripts).some((name) => pattern.test(name)))
    .map(([name]) => name);
}

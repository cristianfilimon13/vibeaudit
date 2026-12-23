/**
 * Harness for tests that call the real `runAudit` on the test database, with a
 * mocked engine: `seedAuditRun` writes a run that is ready to start, and
 * `syntheticReport` builds the text that the engine returns.
 *
 * `vi.mock` is hoisted in the file that calls it, so it cannot live here. Each
 * test file declares these mocks itself (`tests/db/audit/import-findings.test.ts`
 * is an example):
 *
 *   @/lib/prisma                  the `dbClient` of `tests/db/setup.ts`
 *   @/lib/logger                  no-op functions
 *   @/lib/queue/client            `getRedisConnection` with `get` and `set`
 *   @/lib/audit/quality-llm       `sendQualityPrompt`
 *   the engine adapter            e.g. `sendPromptViaCli` in
 *                                 @/lib/audit/claude-cli-client. It returns the report.
 *   @/lib/audit/backend           `resolveAuditBackend`, with the engine of the run
 *   @/lib/audit/graph/fresh       `ensureGraphFresh`, with status "no-graph"
 *   @/lib/audit/static-analyzers  an empty report and no static findings
 *   @/lib/audit/phase-detector    `detectAuditPhases` that throws: the phases are stored
 *   @/lib/audit/run-cancellation  a signal that never aborts
 *
 * Do not mock `@/lib/env`: the harness points the clone directory at a temp
 * folder through the environment.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vitest";
import type { AuditDomain, AuditEngine, AuditRunStatus, FindingSeverity } from "@/generated/prisma";
import { dbClient } from "../setup";

export interface SyntheticFinding {
  /** Letter and number, e.g. `H-01`. The letter gives the severity. */
  ref: string;
  title: string;
  file: string;
  line?: number;
  /** Markdown below the `**Details:**` label. It can hold code blocks. */
  body?: string;
}

export interface SyntheticReportOptions {
  findings?: readonly SyntheticFinding[];
  /**
   * The severity table. By default it counts `findings`. A severity left out is
   * 0. `null` leaves the whole table out.
   */
  declared?: Partial<Record<FindingSeverity, number>> | null;
  /** `false` leaves out the last section, `## Coverage`. */
  coverage?: boolean;
  /** The audited domain. The parser warns about a category of another domain. */
  domain?: AuditDomain;
}

export interface SeedAuditRunOptions {
  /** Default: `claude_cli`. */
  engine?: AuditEngine;
  /** Default: `PENDING`. */
  status?: AuditRunStatus;
}

export interface SeededAuditRun {
  userId: string;
  projectId: string;
  runId: string;
  /** In the order of the domains. */
  promptIds: string[];
  /** Deletes the rows and the files. Call it also when the test fails. */
  cleanup(): Promise<void>;
}

const SEVERITY_OF_REF: Record<string, FindingSeverity> = {
  C: "CRITICAL",
  H: "HIGH",
  M: "MEDIUM",
  L: "LOW",
  I: "INFO",
};
const SEVERITIES = Object.values(SEVERITY_OF_REF);

const DEFAULT_FINDINGS: readonly SyntheticFinding[] = [
  { ref: "H-01", title: "Missing input check", file: "src/api.ts", line: 1 },
];

/** A report in the shape of `AUDIT_OUTPUT_FORMAT`. By default, valid with one finding. */
export function syntheticReport(options: SyntheticReportOptions = {}): string {
  const { findings = DEFAULT_FINDINGS, coverage = true, domain = "SECURITY" } = options;
  const declared = options.declared === undefined ? countBySeverity(findings) : options.declared;

  const sections = [
    `---\ndomain: ${domain}\n---`,
    "## Summary\n\nA synthetic report for a test.",
    ...(declared ? [severityTable(declared)] : []),
    ...findings.map((finding) => findingSection(finding, domain)),
    ...(coverage ? [coverageSection(findings)] : []),
  ];
  return `${sections.join("\n\n")}\n`;
}

function countBySeverity(findings: readonly SyntheticFinding[]): Partial<Record<FindingSeverity, number>> {
  const counts: Partial<Record<FindingSeverity, number>> = {};
  for (const { ref } of findings) {
    const severity = SEVERITY_OF_REF[ref[0]];
    if (!severity) throw new Error(`Finding ref ${ref} does not start with C, H, M, L or I`);
    counts[severity] = (counts[severity] ?? 0) + 1;
  }
  return counts;
}

function severityTable(declared: Partial<Record<FindingSeverity, number>>): string {
  return [
    "| Severity | Count |",
    "|----------|-------|",
    ...SEVERITIES.map((severity) => `| ${severity} | ${declared[severity] ?? 0} |`),
  ].join("\n");
}

function findingSection(finding: SyntheticFinding, domain: AuditDomain): string {
  const { ref, title, file, line, body = "The synthetic check found a problem here." } = finding;
  return [
    `### ${ref}: ${title}`,
    "",
    `- **File:** \`${file}\`${line === undefined ? "" : ` (line ${line})`}`,
    `- **Category:** ${domain}`,
    "- **Risk:** A synthetic risk.",
    "- **Details:**",
    body,
    "- **Remediation:** Apply the synthetic fix.",
  ].join("\n");
}

function coverageSection(findings: readonly SyntheticFinding[]): string {
  const refs = findings.map(({ ref }) => ref).join(", ");
  return [
    "## Coverage",
    "",
    `1. Input validation: ${refs ? `covered — findings: ${refs}` : "covered — clean"}`,
    "2. Error handling: covered — clean",
  ].join("\n");
}

// The clone directory is one setting for the whole process, so the live seeds of
// a test file share one folder. The cleanup of the last one deletes it and puts the
// environment back.
interface Workspace {
  root: string;
  seeds: number;
  previousEnv: [name: string, value: string | undefined][];
}
let workspace: Workspace | null = null;

// The defaults of Prisma are 2 s to get a connection and 5 s for the transaction.
// On a loaded machine the first connection, or one INSERT for each domain of a
// large run, can take longer.
const SEED_TX_LIMITS = { maxWait: 30_000, timeout: 30_000 };

function openWorkspace(): string {
  if (!workspace) {
    const root = mkdtempSync(join(tmpdir(), "vibeaudit-audit-run-"));
    const env = {
      // `validateEnv` keeps its first result unless NODE_ENV is "test". Vitest sets
      // that value only when the shell has none.
      NODE_ENV: "test",
      ALLOW_FILESYSTEM_PROJECTS: "true",
      FS_PROJECT_ROOT: join(root, "sources"),
      CLONE_BASE_DIR: join(root, "clones"),
    };
    workspace = { root, seeds: 0, previousEnv: Object.keys(env).map((name) => [name, process.env[name]]) };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  }
  workspace.seeds += 1;
  return workspace.root;
}

/** Called once for each `openWorkspace`. */
function closeWorkspace(): void {
  if (!workspace) return;
  workspace.seeds -= 1;
  if (workspace.seeds > 0) return;
  for (const [name, value] of workspace.previousEnv) vi.stubEnv(name, value);
  rmSync(workspace.root, { recursive: true, force: true });
  workspace = null;
}

function writeRepo(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "api.ts"), "export const ok = true;\n");
}

/**
 * Every AUDIT row on the ledger of a run: the domain of the result that it bills,
 * or `null` for a call that gave no result. The `null` rows come first, then the
 * domains by name.
 */
export async function auditLedger(auditRunId: string) {
  const rows = await dbClient.apiUsage.findMany({
    where: { auditRunId, kind: "AUDIT" },
    include: { auditResult: { select: { auditPrompt: { select: { domain: true } } } } },
    orderBy: { createdAt: "asc" },
  });
  return rows
    .map(({ auditResult, metadata }) => ({ result: auditResult?.auditPrompt.domain ?? null, metadata }))
    .sort((a, b) => (a.result ?? "").localeCompare(b.result ?? ""));
}

/**
 * A run of a filesystem project that audits `domains` in one phase, with its
 * source folder and its working copy on disk.
 */
export async function seedAuditRun(
  domains: readonly AuditDomain[],
  options: SeedAuditRunOptions = {},
): Promise<SeededAuditRun> {
  const suffix = crypto.randomUUID();
  const root = openWorkspace();
  const repoPath = join(root, "sources", suffix);

  let seeded: Omit<SeededAuditRun, "cleanup"> | null = null;
  let closed = false;
  const cleanup = async () => {
    if (!closed) closeWorkspace();
    closed = true;
    if (!seeded) return;
    // Cascades project → run → result → findings, and the usage rows.
    await dbClient.user.deleteMany({ where: { id: seeded.userId } });
    await dbClient.auditPrompt.deleteMany({ where: { id: { in: seeded.promptIds } } });
  };

  // A seed that fails leaves no rows, no folder and no setting, because its caller
  // gets no `cleanup`.
  try {
    seeded = await seedRows(suffix, repoPath, domains, options);
    writeRepo(repoPath);
    // In production the clone worker builds the working copy before `runAudit`.
    writeRepo(join(root, "clones", "fs", seeded.projectId));
    return { ...seeded, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function seedRows(
  suffix: string,
  repoPath: string,
  domains: readonly AuditDomain[],
  options: SeedAuditRunOptions,
): Promise<Omit<SeededAuditRun, "cleanup">> {
  return dbClient.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email: `audit-run-${suffix}@example.com` } });
    const project = await tx.project.create({
      data: {
        userId: user.id,
        name: `Audit run ${suffix}`,
        slug: `audit-run-${suffix}`,
        repoPath,
        repoType: "filesystem",
        // Without stored phases, `runAudit` asks the engine for them.
        config: { auditPhases: { phases: [[...domains]], detectedAt: "2026-12-01T00:00:00.000Z" } },
      },
    });
    const promptIds: string[] = [];
    for (const domain of domains) {
      const prompt = await tx.auditPrompt.create({
        data: {
          domain,
          version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
          name: `Synthetic ${domain}`,
          content: "Audit the synthetic repository.",
          active: true,
        },
      });
      promptIds.push(prompt.id);
    }
    const run = await tx.auditRun.create({
      data: {
        projectId: project.id,
        slug: `audit-run-${suffix}`,
        status: options.status ?? "PENDING",
        engine: options.engine ?? "claude_cli",
      },
    });
    return { userId: user.id, projectId: project.id, runId: run.id, promptIds };
  }, SEED_TX_LIMITS);
}

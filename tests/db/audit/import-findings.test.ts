import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditDomain } from "@/generated/prisma";
import { dbClient } from "../setup";
import { seedAuditRun, syntheticReport, type SeededAuditRun } from "../helpers/audit-run";

// The path from the text of the auditor to the rows in PostgreSQL: the real
// `runAudit`, parser, redaction and transaction. Only the engine is mocked.

const mocks = vi.hoisted(() => ({
  sendPromptViaCli: vi.fn(),
  redis: new Map<string, string>(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/logger", () => ({ log: mocks.log }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    get: async (key: string) => mocks.redis.get(key) ?? null,
    set: async (key: string, value: string) => {
      mocks.redis.set(key, value);
      return "OK";
    },
  }),
}));
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: vi.fn() }));
vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: (...args: unknown[]) => mocks.sendPromptViaCli(...args),
}));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({ engine: "claude_cli", backend: "claude_cli", source: "database" }),
}));
vi.mock("@/lib/audit/graph/fresh", () => ({ ensureGraphFresh: async () => ({ status: "no-graph" }) }));
vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: async () => ({ findings: [], diagnostics: [], results: [] }),
  renderStaticAnalyzerEvidence: () => "",
  findingsForDomain: () => [],
  persistStaticFindingsForResult: async () => 0,
}));
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: async () => {
    throw new Error("phase detection must not run: the project has stored phases");
  },
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: async () => ({ signal: new AbortController().signal, stop: () => undefined }),
  CANCELLATION_POLL_MS: 15_000,
}));
// The recovery script loads the dotenv file of the checkout, which names the dev database.
vi.mock("dotenv/config", () => ({}));

import { surrogateFingerprint } from "@/lib/audit/fingerprint";
import { refineAuditRun } from "@/lib/audit/refinement";
import { runAudit } from "@/lib/audit/runner";
import { reparseLlmFindings } from "../../../scripts/reparse-llm-findings";

const runs: SeededAuditRun[] = [];
const triggers: { trigger: string; fn: string }[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.redis.clear();
});

afterEach(async () => {
  for (const { trigger, fn } of triggers.splice(0)) {
    await dbClient.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trigger} ON findings`);
    await dbClient.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
  }
  for (const run of runs.splice(0)) await run.cleanup();
});

/** Runs one audit in which the CLI returns the given report for each domain. */
async function audit(reports: Partial<Record<AuditDomain, string>>): Promise<string> {
  const run = await seedAuditRun(Object.keys(reports) as AuditDomain[]);
  runs.push(run);
  mocks.sendPromptViaCli.mockImplementation(async (_system: string, user: string) => {
    const domain = /^Domain: (\w+)$/m.exec(user)?.[1] as AuditDomain;
    return {
      content: reports[domain],
      model: "claude-sonnet-4-6",
      inputTokens: 100,
      outputTokens: 20,
      tokensUsed: 120,
      durationMs: 1,
    };
  });
  await runAudit(run.runId);
  return run.runId;
}

async function liveResult(auditRunId: string, domain: AuditDomain) {
  const results = await dbClient.auditResult.findMany({
    where: { auditRunId, deletedAt: null, auditPrompt: { domain } },
    include: { findings: { where: { deletedAt: null }, orderBy: { findingRef: "asc" } } },
  });
  expect(results).toHaveLength(1);
  return results[0];
}

// Makes Postgres drop one row of the INSERT without an error, so that only the
// row count shows that a finding is missing.
async function skipFindingInsertsWith(title: string): Promise<void> {
  const id = crypto.randomUUID().replace(/-/g, "");
  const fn = `import_test_skip_${id}`;
  const trigger = `import_test_skip_trg_${id}`;
  triggers.push({ trigger, fn });
  await dbClient.$executeRawUnsafe(
    `CREATE FUNCTION ${fn}() RETURNS trigger AS $$
     BEGIN
       RETURN NULL;
     END;
     $$ LANGUAGE plpgsql`,
  );
  await dbClient.$executeRawUnsafe(
    `CREATE TRIGGER ${trigger} BEFORE INSERT ON findings
     FOR EACH ROW WHEN (NEW.title = '${title}')
     EXECUTE FUNCTION ${fn}()`,
  );
}

// Each case seeds a run and starts the real `runAudit`. On a loaded machine that
// can pass the 5 s default.
const DB_CASE = { timeout: 30_000 };

describe("finding import of a run (real DB)", DB_CASE, () => {
  it("keeps two findings with different IDs and the same title and file", async () => {
    const title = "Missing owner check";
    const file = "src/api/orders.ts";
    const runId = await audit({
      SECURITY: syntheticReport({
        findings: [
          { ref: "H-01", title, file, line: 12, body: "The read path has no owner check." },
          { ref: "M-01", title, file, line: 48, body: "The export path has no owner check." },
        ],
      }),
    });

    const result = await liveResult(runId, "SECURITY");
    expect(result.findings.map(({ findingRef, severity, lineNumber }) => ({ findingRef, severity, lineNumber }))).toEqual([
      { findingRef: "H-01", severity: "HIGH", lineNumber: 12 },
      { findingRef: "M-01", severity: "MEDIUM", lineNumber: 48 },
    ]);
    const [first, second] = result.findings;
    // The first row keeps the formula of the rows that are already stored.
    expect(first.fingerprint).toBe(surrogateFingerprint(result.id, "LLM", file, title));
    expect(second.fingerprint).toBe(
      createHash("sha256").update(`${result.id}LLM${file}${title}M-01`).digest("hex"),
    );
    expect(result.findingsCompleteAt).toEqual(expect.any(Date));
    expect(result.refinedSeverityCounts).toMatchObject({ HIGH: 1, MEDIUM: 1 });
  });

  it("stores every finding of a report with a Markdown example in the middle", async () => {
    const runId = await audit({
      SECURITY: syntheticReport({
        findings: [
          { ref: "H-01", title: "Weak session timeout", file: "src/session.ts" },
          {
            ref: "M-01",
            title: "Runbook misses the rollback step",
            file: "docs/runbook.md",
            body: [
              "The runbook needs a section like this one:",
              "```md",
              "## Rollback",
              "",
              "### H-09: Example title",
              "- **File:** `src/example.ts`",
              "```",
            ].join("\n"),
          },
          { ref: "M-02", title: "Verbose error answer", file: "src/errors.ts" },
          { ref: "L-01", title: "Unused export", file: "src/unused.ts" },
        ],
      }),
    });

    const result = await liveResult(runId, "SECURITY");
    expect(result.findings.map(({ findingRef }) => findingRef)).toEqual(["H-01", "L-01", "M-01", "M-02"]);
    expect(result.findingsCompleteAt).toEqual(expect.any(Date));
    const usage = await dbClient.apiUsage.findMany({ where: { auditRunId: runId } });
    expect(usage).toEqual([expect.objectContaining({ kind: "AUDIT", auditResultId: result.id, metadata: null })]);
  });

  it("rolls the domain back when PostgreSQL stores fewer rows than the report has", async () => {
    const skipped = `Skipped by the test ${crypto.randomUUID()}`;
    await skipFindingInsertsWith(skipped);

    // The second domain keeps the run below the limit of failed domains.
    const runId = await audit({
      SECURITY: syntheticReport({
        findings: [
          { ref: "H-01", title: "Weak session timeout", file: "src/session.ts" },
          { ref: "M-01", title: skipped, file: "src/errors.ts" },
        ],
      }),
      ACCESSIBILITY: syntheticReport({ domain: "ACCESSIBILITY" }),
    });

    const failed = await liveResult(runId, "SECURITY");
    expect(failed.findings).toEqual([]);
    expect(failed).toMatchObject({ grade: null, gradeRefined: null, findingsCompleteAt: null });
    expect(failed.markdownRaw).toContain("# SECURITY Audit Failed");
    expect(
      await dbClient.finding.count({
        where: { auditResult: { auditRunId: runId, auditPrompt: { domain: "SECURITY" } } },
      }),
    ).toBe(0);

    const complete = await liveResult(runId, "ACCESSIBILITY");
    expect(complete.findings).toHaveLength(1);
    expect(complete.findingsCompleteAt).toEqual(expect.any(Date));

    // Each call that was paid for and lost has its own ledger row.
    const securityCalls = mocks.sendPromptViaCli.mock.calls.filter(([, user]) => user.startsWith("Domain: SECURITY"));
    expect(securityCalls.length).toBeGreaterThan(0);
    const lost = await dbClient.apiUsage.findMany({ where: { auditRunId: runId, auditResultId: null } });
    expect(lost.map(({ metadata }) => metadata)).toEqual(
      securityCalls.map(() => ({ lostWork: true, reason: "persist_failed", domain: "SECURITY" })),
    );
    // The failure reports numbers, never the text of a finding.
    expect(JSON.stringify([failed.markdownRaw, mocks.log.warn.mock.calls, mocks.log.error.mock.calls])).not.toContain(
      skipped,
    );
  });

  it("masks a secret in the body before the row is written", async () => {
    // Fake, and joined here so that no scanner reads it as a key.
    const secret = ["sk", "synthetic", "not", "a", "real", "key"].join("-");
    const runId = await audit({
      SECURITY: syntheticReport({
        findings: [
          {
            ref: "C-01",
            title: "Provider key in the source",
            file: "src/config.ts",
            body: `The key ${secret} is committed.\n\`\`\`ts\nconst key = "${secret}";\n\`\`\``,
          },
        ],
      }),
    });

    const result = await liveResult(runId, "SECURITY");
    expect(result.findings).toHaveLength(1);
    const [finding] = result.findings;
    expect(finding).toMatchObject({ redactionApplied: true, codeSnippet: 'const key = "sk-***REDACTED***";' });
    expect(finding.description).toBe("The key sk-***REDACTED*** is committed.");
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  // The recovery script reads the stored text again. A row that it does not
  // recognize would come back as a second copy of a finding that the user has.
  it("leaves nothing for the recovery script to insert, before and after the refinement", async () => {
    // Fake, and joined here so that no scanner reads it as a key.
    const secret = ["sk", "synthetic", "not", "a", "real", "key"].join("-");
    const file = "src/api/orders.ts";
    const findings = [
      { ref: "C-01", title: `Key ${secret} in the source`, file: `config/${secret}.json` },
      { ref: "H-01", title: "Missing owner check", file },
      { ref: "M-01", title: "Missing owner check", file },
      { ref: "M-01", title: "Missing rate limit", file },
      // The refinement clears a file with a space in it.
      { ref: "L-01", title: "Runbook misses the rollback step", file: "docs/run book.md" },
      { ref: "L-02", title: "Runbook misses the rollback step", file: "docs/run book.md" },
    ];
    const runId = await audit({ SECURITY: syntheticReport({ findings }) });
    const { id, findings: imported } = await liveResult(runId, "SECURITY");
    expect(imported).toHaveLength(findings.length);
    // A dry run: this database also holds the rows of other test files.
    const recoverable = async () =>
      (await reparseLlmFindings({ apply: false })).results.find((result) => result.id === id);

    expect(await recoverable()).toBeUndefined();

    await refineAuditRun(runId);
    const { findings: refined } = await liveResult(runId, "SECURITY");
    expect(refined.filter(({ findingRef }) => findingRef?.startsWith("L-")).map(({ filePath }) => filePath)).toEqual([
      null,
      null,
    ]);
    expect(await recoverable()).toBeUndefined();
  });
});

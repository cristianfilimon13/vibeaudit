/**
 * Replays stored reports through the real `runAudit` and compares the rows in
 * PostgreSQL with a reference list. The reports and the list stay outside the
 * repository, so the case is skipped when the two variables are not set:
 *
 *   AUDIT_REPLAY_DIR        a directory with one `<DOMAIN>.md` file for each of the 16
 *                           domains. The name is a value of `AuditDomain`, e.g.
 *                           `SECURITY.md`. The file holds the text of the auditor,
 *                           unmodified. Other files are ignored.
 *   AUDIT_REPLAY_REFERENCE  a CSV file with the columns `domain,findingRef`, e.g.
 *                           `SECURITY,H-01`: one line for each of the 248 findings
 *                           that must be stored. No quotes. Other columns are ignored.
 *
 * The reports can be private. A failure shows only domains and finding IDs.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, parse } from "node:path";

import { afterEach, expect, it, vi } from "vitest";
import { AuditDomain } from "@/generated/prisma";
import { dbClient } from "../setup";
import { seedAuditRun, type SeededAuditRun } from "../helpers/audit-run";

const mocks = vi.hoisted(() => ({ sendPromptViaCli: vi.fn(), redis: new Map<string, string>() }));

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));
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

import { runAudit } from "@/lib/audit/runner";

const replayDir = process.env.AUDIT_REPLAY_DIR;
const referenceFile = process.env.AUDIT_REPLAY_REFERENCE;

// One run writes every domain. A failed domain waits 5 s before its second attempt.
const REPLAY_TIMEOUT_MS = 180_000;
const CLEANUP_TIMEOUT_MS = 60_000;

// The size of the reference. A shorter list would also match a shorter import.
const REFERENCE_FINDINGS = 248;

let run: SeededAuditRun | null = null;

afterEach(async () => {
  await run?.cleanup();
  run = null;
}, CLEANUP_TIMEOUT_MS);

function readReports(dir: string): Map<AuditDomain, string> {
  const reports = new Map<AuditDomain, string>();
  for (const file of readdirSync(dir)) {
    const { name, ext } = parse(file);
    if (ext !== ".md") continue;
    const domain = Object.values(AuditDomain).find((value) => value === name);
    if (domain) reports.set(domain, readFileSync(join(dir, file), "utf8"));
  }
  return reports;
}

/** The `DOMAIN ID` pairs of the reference, sorted. */
function readReference(file: string): string[] {
  const [header, ...rows] = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => line.split(","));
  const domain = header?.indexOf("domain") ?? -1;
  const findingRef = header?.indexOf("findingRef") ?? -1;
  if (domain < 0 || findingRef < 0) {
    throw new Error("AUDIT_REPLAY_REFERENCE needs the columns domain and findingRef");
  }
  return rows.map((row) => `${row[domain]} ${row[findingRef]}`).sort();
}

// With only one of the variables the case runs and fails: a wrong setup must
// not read as a skipped or a green proof.
it.skipIf(!replayDir && !referenceFile)(
  "stores exactly the findings of the reference (real DB)",
  async () => {
    if (!replayDir || !referenceFile) {
      throw new Error("Set both AUDIT_REPLAY_DIR and AUDIT_REPLAY_REFERENCE, or neither");
    }
    const reports = readReports(replayDir);
    const expected = readReference(referenceFile);
    const domains = [...reports.keys()].sort();
    expect(domains, "the domains in AUDIT_REPLAY_DIR").toEqual(Object.values(AuditDomain).sort());
    expect(expected.length, "the findings in AUDIT_REPLAY_REFERENCE").toBe(REFERENCE_FINDINGS);

    // The fields of a normal answer, with no sign that the text is complete.
    mocks.sendPromptViaCli.mockImplementation(async (_system: string, user: string) => ({
      content: reports.get(/^Domain: (\w+)$/m.exec(user)?.[1] as AuditDomain),
      model: "claude-sonnet-4-6",
      inputTokens: 100,
      outputTokens: 20,
      tokensUsed: 120,
      durationMs: 1,
    }));
    run = await seedAuditRun(domains);
    await runAudit(run.runId);

    // `runAudit` stops before the refinement, so these are the imported rows.
    const results = await dbClient.auditResult.findMany({
      where: { auditRunId: run.runId, deletedAt: null },
      select: {
        findingsCompleteAt: true,
        auditPrompt: { select: { domain: true } },
        findings: { where: { deletedAt: null }, select: { source: true, findingRef: true } },
      },
    });
    const rows = results.flatMap(({ auditPrompt, findings }) =>
      findings.map(({ source, findingRef }) => ({ source, pair: `${auditPrompt.domain} ${findingRef}` })),
    );
    const llmPairs = rows.filter(({ source }) => source === "LLM").map(({ pair }) => pair);
    const otherPairs = rows.filter(({ source }) => source !== "LLM").map(({ pair }) => pair);

    // Arrays, not sets: a pair that is stored twice is also a difference.
    expect(llmPairs.sort()).toEqual(expected);
    // The mocked static analyzers find nothing, so no other source has a row.
    expect(otherPairs).toEqual([]);
    const complete = results.filter(({ findingsCompleteAt }) => findingsCompleteAt !== null);
    expect(complete.map(({ auditPrompt }) => auditPrompt.domain).sort()).toEqual(domains);
  },
  REPLAY_TIMEOUT_MS,
);

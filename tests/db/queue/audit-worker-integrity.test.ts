import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuditDomain } from "@/generated/prisma";
import type { AuditJobData } from "@/lib/queue/audit-queue";
import { dbClient } from "../setup";
import { seedAuditRun, syntheticReport, type SeededAuditRun } from "../helpers/audit-run";

// One audit job from end to end: the processor of the worker, the real `runAudit`
// and the real refinement. Only the engine and the quality calls are simulated.
// The run is what a reader of the results gets: one domain with findings, one
// clean domain and one domain whose answer was interrupted (ADR-47).

const mocks = vi.hoisted(() => ({
  sendPromptViaCli: vi.fn(),
  sendQualityPrompt: vi.fn(),
  fetch: vi.fn((): never => {
    throw new Error("A test must not use the network");
  }),
}));

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));
// An empty Redis: each read is a miss and each lock is free.
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    get: async () => null,
    set: async () => "OK",
    mget: async (...keys: string[]) => keys.map(() => null),
    pipeline: () => {
      const replies: [null, "OK"][] = [];
      const add = () => replies.push([null, "OK"]);
      return { set: add, del: add, exec: async () => replies };
    },
  }),
}));
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mocks.sendQualityPrompt(...args),
}));
vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: (...args: unknown[]) => mocks.sendPromptViaCli(...args),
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
vi.mock("@/lib/notifications/send-run-email", () => ({
  sendRunCompleteEmail: async () => ({ skipped: true }),
  sendRunFailedEmail: async () => ({ skipped: true }),
}));

type CapturedProcessor = (job: {
  id: string;
  name: string;
  queueName: string;
  data: ReturnType<typeof signJobData<AuditJobData>>;
}) => Promise<void>;

const workerState = vi.hoisted(() => ({ processor: null as CapturedProcessor | null }));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    _name: string,
    processor: CapturedProcessor,
  ) {
    workerState.processor = processor;
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
  Job: class Job {},
  DelayedError: class extends Error {},
}));

import type { ClaudeResponse } from "@/lib/audit/claude-client";
import { isFailedDomainResult } from "@/lib/audit/domain-failure";
import { startAuditWorker, stopAuditWorker } from "@/lib/queue/audit-worker";
import { signJobData } from "@/lib/queue/signing";

const WITH_FINDINGS = "SECURITY";
const CLEAN = "ACCESSIBILITY";
const INTERRUPTED = "PERFORMANCE";

// The evidence rules read the seeded `src/api.ts`. A title that shares no word
// with the cited line hides its finding.
const H_01 = { ref: "H-01", title: "Export accepts any input", file: "src/api.ts", line: 1 };
const M_01 = { ref: "M-01", title: "Const flag is always true", file: "src/api.ts", line: 1 };
const CITED_LINE = "export const ok = true;";

// The interrupted answer is a full report with a finding. Only the signal of the
// engine shows that it is not the final text.
const ANSWERS: Partial<Record<AuditDomain, Pick<ClaudeResponse, "content" | "completion">>> = {
  [WITH_FINDINGS]: {
    content: syntheticReport({ domain: WITH_FINDINGS, findings: [H_01, M_01] }),
    completion: { state: "complete" },
  },
  [CLEAN]: {
    content: syntheticReport({ domain: CLEAN, findings: [] }),
    completion: { state: "complete" },
  },
  [INTERRUPTED]: {
    content: syntheticReport({
      domain: INTERRUPTED,
      findings: [{ ref: "H-01", title: "Export blocks the event loop", file: "src/api.ts", line: 1 }],
    }),
    completion: { state: "interrupted", reason: "max_turns" },
  },
};
const DOMAINS = [WITH_FINDINGS, CLEAN, INTERRUPTED] as const;

const USAGE = {
  model: "claude-sonnet-4-6",
  inputTokens: 100,
  outputTokens: 20,
  tokensUsed: 120,
  durationMs: 1,
} satisfies Partial<ClaudeResponse>;

/** The domain that a prompt of the runner audits. */
function domainOf(userPrompt: string): AuditDomain | undefined {
  return DOMAINS.find((domain) => userPrompt.startsWith(`Domain: ${domain}\n`));
}

async function answerAudit(_system: string, user: string): Promise<ClaudeResponse> {
  const domain = domainOf(user);
  const answer = domain && ANSWERS[domain];
  if (!answer) throw new Error("The engine got a prompt that this run does not expect");
  return { ...USAGE, ...answer };
}

/** The reviewer confirms each finding with a quote from its snippet. */
async function confirmFindings(_system: string, user: string) {
  const { findings } = JSON.parse(user) as { findings: { findingId: string }[] };
  const results = findings.map(({ findingId }) => ({
    findingId,
    verdict: "VERIFIED",
    reason: "The snippet shows it.",
    citation: CITED_LINE,
    reviewedSeverity: null,
  }));
  return { response: { ...USAGE, content: JSON.stringify({ results }) }, viaCli: true };
}

async function processJob(data: AuditJobData): Promise<void> {
  startAuditWorker();
  if (!workerState.processor) throw new Error("Audit worker processor was not captured");
  await workerState.processor({
    id: "job-1",
    name: "audit-run",
    queueName: "audit-runs",
    data: signJobData("audit-runs", "audit-run", data),
  });
}

// The job goes through three audits, the refinement and the real locks. On a
// loaded machine that can pass the 10 s default of a hook.
const JOB_TIMEOUT_MS = 60_000;

describe("audit worker with an interrupted domain (real DB)", () => {
  let run: SeededAuditRun;

  beforeAll(async () => {
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.sendPromptViaCli.mockImplementation(answerAudit);
    mocks.sendQualityPrompt.mockImplementation(confirmFindings);
    run = await seedAuditRun(DOMAINS);
    await processJob({ auditRunId: run.runId });
  }, JOB_TIMEOUT_MS);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await stopAuditWorker();
    await run?.cleanup();
  }, JOB_TIMEOUT_MS);

  /** The one result of a domain. Its deleted findings are here too. */
  async function resultOf(domain: AuditDomain) {
    const results = await dbClient.auditResult.findMany({
      where: { auditRunId: run.runId, auditPrompt: { domain } },
      include: {
        auditPrompt: { select: { domain: true } },
        findings: { orderBy: { findingRef: "asc" } },
      },
    });
    expect(results).toHaveLength(1);
    expect(results[0].deletedAt).toBeNull();
    return results[0];
  }

  it("refines the run after the audit", async () => {
    const refinement = await dbClient.auditRefinementRun.findUnique({ where: { auditRunId: run.runId } });

    expect(refinement).toMatchObject({ status: "COMPLETED", findingsInput: 2, findingsVisible: 2 });
  });

  it("certifies the domain with findings and keeps its rows", async () => {
    const result = await resultOf(WITH_FINDINGS);

    expect(result.findings).toMatchObject([
      { findingRef: "H-01", title: H_01.title, severity: "HIGH", visibleInReport: true, reviewerVerdict: "VERIFIED" },
      { findingRef: "M-01", title: M_01.title, severity: "MEDIUM", visibleInReport: true },
    ]);
    expect(result.findingsCompleteAt).toBeInstanceOf(Date);
    expect(result.gradeRefined).toEqual(expect.any(String));
    expect(isFailedDomainResult(result)).toBe(false);
  });

  it("certifies and grades the domain with zero findings", async () => {
    const result = await resultOf(CLEAN);

    expect(result.findings).toEqual([]);
    expect(result.findingsCompleteAt).toBeInstanceOf(Date);
    expect(result.gradeRefined).toEqual(expect.any(String));
    expect(isFailedDomainResult(result)).toBe(false);
  });

  it("fails the interrupted domain with no grade, no certificate and no finding", async () => {
    const result = await resultOf(INTERRUPTED);

    expect(isFailedDomainResult(result)).toBe(true);
    expect(result).toMatchObject({ grade: null, gradeRefined: null, findingsCompleteAt: null, findings: [] });
    expect(result.markdownRaw).toBe(
      `# ${INTERRUPTED} Audit Failed\n\nError: The engine stopped before it finished the report. Nothing from this answer was saved.`,
    );
  });

  it("calls the engine once for each domain and never uses the network", () => {
    const audited = mocks.sendPromptViaCli.mock.calls.map(([, user]) => domainOf(user));

    expect(audited.sort()).toEqual([...DOMAINS].sort());
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

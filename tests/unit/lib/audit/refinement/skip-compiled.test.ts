// @vitest-environment node
/**
 * Refinement skips COMPILED results: the results
 * load filters `mode: "OPEN"`, so no rule (format, evidence, reviewer, the
 * cross-domain dedupe, visibility, scoring) ever sees a checklist scorecard or
 * its mirrored findings.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RuleContext } from "@/lib/audit/refinement";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  runPipeline: vi.fn(),
  persist: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { auditRun: { findUnique: (...args: unknown[]) => mocks.findUnique(...args), updateMany: vi.fn() } },
}));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi.fn().mockResolvedValue({ engine: "claude_cli" }),
}));
vi.mock("@/lib/audit/anthropic-key", () => ({ resolveClaudeKeyForRun: vi.fn() }));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => true }));
vi.mock("@/lib/audit/refinement/pipeline", () => ({
  runPipeline: (...args: unknown[]) => mocks.runPipeline(...args),
}));
vi.mock("@/lib/audit/refinement/persistence", () => ({
  persistRefinement: (...args: unknown[]) => mocks.persist(...args),
}));

import { refineAuditRun } from "@/lib/audit/refinement";

function finding(id: string, fingerprint: string) {
  return {
    id,
    status: "OPEN",
    severity: "HIGH",
    reviewedSeverity: null,
    title: "Unauthenticated route",
    description: "d",
    filePath: "src/app/api/health/route.ts",
    lineNumber: 1,
    codeSnippet: null,
    suggestion: null,
    acceptedRiskId: null,
    sourceMetadata: null,
    qualityStatus: null,
    visibleInReport: true,
    qualityReasons: [],
    redactionApplied: false,
    fingerprint,
    duplicateGroupKey: null,
    duplicateOfId: null,
    reviewerVerdict: null,
    reviewerReason: null,
    reviewerCitation: null,
  };
}

const RESULTS = [
  {
    id: "result-open",
    mode: "OPEN",
    auditPrompt: { domain: "ARCHITECTURE" },
    markdownRaw: "# Architecture",
    markdownRefined: null,
    grade: null,
    gradeRefined: "B",
    cleanupEffort: "S",
    score: null,
    scoreRefined: null,
    refinedSeverityCounts: null,
    findings: [finding("f-open", "fp-open")],
  },
  {
    id: "result-compiled",
    mode: "COMPILED",
    auditPrompt: { domain: "SECURITY" },
    markdownRaw: "# SECURITY — compiled checklist",
    markdownRefined: null,
    grade: "D",
    gradeRefined: "D",
    cleanupEffort: "S",
    score: 65,
    scoreRefined: 65,
    refinedSeverityCounts: null,
    findings: [finding("f-checklist", "fp-checklist")],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  // The fake DB applies the `mode` / `id` filters of the results include, like Postgres would.
  mocks.findUnique.mockImplementation(async (args: { include: { results: { where: { mode?: string; id?: string } } } }) => {
    const { mode, id } = args.include.results.where;
    return {
      id: "run-1",
      projectId: "project-1",
      branch: "main",
      engine: "claude_cli",
      engineModel: null,
      keySource: "managed",
      project: { id: "project-1", userId: "user-1", useByok: false, repoPath: "/tmp/repo", lastIndexedSha: null },
      refinementRun: null,
      results: RESULTS.filter(
        (result) => (mode === undefined || result.mode === mode) && (id === undefined || result.id === id)
      ),
    };
  });
  mocks.runPipeline.mockImplementation(async (_rules: unknown, ctx: RuleContext) => ({ context: ctx, outcomes: [] }));
  mocks.persist.mockResolvedValue(undefined);
});

describe("refineAuditRun — COMPILED results", () => {
  it("loads only OPEN results", async () => {
    await refineAuditRun("run-1");

    const where = mocks.findUnique.mock.calls[0][0].include.results.where;
    expect(where).toMatchObject({ deletedAt: null, mode: "OPEN" });
  });

  it("no rule sees the scorecard or its mirrored findings", async () => {
    await refineAuditRun("run-1");

    const ctx = mocks.runPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.results.map((result) => result.auditResultId)).toEqual(["result-open"]);
    expect(ctx.findings.map((f) => f.id)).toEqual(["f-open"]);
  });

  it("keeps the mode filter on a scoped rescan", async () => {
    await refineAuditRun("run-1", { scopeAuditResultId: "result-compiled" });

    const where = mocks.findUnique.mock.calls[0][0].include.results.where;
    expect(where).toEqual({ deletedAt: null, mode: "OPEN", id: "result-compiled" });
    const ctx = mocks.runPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.results).toEqual([]);
  });
});

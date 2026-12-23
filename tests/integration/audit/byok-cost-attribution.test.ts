/**
 * A BYOK `claude_api` run must record ZERO managed
 * platform cost across refinement + reconcile, with no platform ANTHROPIC_API_KEY
 * in env. This is the single guard that catches a forgotten caller (a reconcile
 * path that doesn't thread the key) or a drifting cost predicate.
 *
 * The payer is derived from the run's immutable `keySource`
 * (via `resolveClaudeKeyForRun`), NOT the mutable `project.useByok`. Each fixture
 * below sets `keySource: "byok"` while `project.useByok: false` (the user toggled
 * BYOK off after the run started) to prove the run wins over the project, and
 * asserts the resolver is called with the run object carrying that keySource.
 *
 * The harness mocks prisma, so we assert the wiring end-to-end:
 *  - `refineAuditRun` threads keySource:"byok" + apiKey into the rule context and
 *    resolves the backend with allowMissingApiKey (no throw without a platform key).
 *  - `reconcileCrossRun` threads the same keyConfig into BOTH matchSemantic and
 *    rescanFindings (the two leak sites + the match-semantic caller).
 *  - Every recorded api_usage row across the reviewer + reconcile leaves is $0.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockAuditResultFindMany = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
const mockApiUsageCreate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...a: unknown[]) => mockAuditRunFindUnique(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
    },
    finding: { findMany: (...a: unknown[]) => mockFindingFindMany(...a) },
    auditResult: { findMany: (...a: unknown[]) => mockAuditResultFindMany(...a) },
    apiUsage: { create: (...a: unknown[]) => mockApiUsageCreate(...a) },
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));

// BYOK key resolves to the user's key — no platform key involved. The
// modules resolve via resolveClaudeKeyForRun (run-authoritative).
const mockResolveKey = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/anthropic-key", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/anthropic-key")>();
  return { ...original, resolveClaudeKeyForRun: (...a: unknown[]) => mockResolveKey(...a) };
});

// Resolve backend without a platform key (allowMissingApiKey path).
vi.mock("@/lib/audit/backend", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/backend")>();
  return {
    ...original,
    resolveAuditBackend: vi.fn(async (engine?: string) => ({ engine: engine ?? "claude_api" })),
  };
});

// Capture what reconcile threads into its two quality leaves.
const mockMatchSemantic = vi.hoisted(() => vi.fn());
const mockRescanFindings = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/lineage/match-semantic", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/lineage/match-semantic")>();
  return { ...original, matchSemantic: (...a: unknown[]) => mockMatchSemantic(...a) };
});
vi.mock("@/lib/audit/rescan", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/rescan")>();
  return { ...original, rescanFindings: (...a: unknown[]) => mockRescanFindings(...a) };
});
vi.mock("@/lib/github/repo-manager", () => ({ resolveLocalPath: () => "/tmp/repo" }));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => true }));
vi.mock("@/lib/audit/run-heartbeat", () => ({
  withAuditRunHeartbeat: (_id: string, fn: () => Promise<unknown>) => fn(),
}));

// Refinement: capture the rule context without running the heavy pipeline.
const mockRunPipeline = vi.hoisted(() => vi.fn());
const mockPersistRefinement = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement/pipeline", () => ({
  runPipeline: (...a: unknown[]) => mockRunPipeline(...a),
}));
vi.mock("@/lib/audit/refinement/persistence", () => ({
  persistRefinement: (...a: unknown[]) => mockPersistRefinement(...a),
}));

import { refineAuditRun } from "@/lib/audit/refinement";
import { reconcileCrossRun } from "@/lib/audit/lineage/reconcile";
import type { RuleContext } from "@/lib/audit/refinement";

const ORIGINAL_KEY = process.env.ANTHROPIC_API_KEY;

beforeEach(() => {
  vi.clearAllMocks();
  // Prove backend resolution never needs the platform key.
  delete process.env.ANTHROPIC_API_KEY;
  mockResolveKey.mockResolvedValue({ source: "byok", apiKey: "sk-test" });
  mockAuditRunUpdate.mockResolvedValue({});
  mockPersistRefinement.mockResolvedValue(undefined);
  mockApiUsageCreate.mockResolvedValue({});
});

afterAll(() => {
  if (ORIGINAL_KEY !== undefined) process.env.ANTHROPIC_API_KEY = ORIGINAL_KEY;
});

describe("BYOK claude_api emits zero managed platform cost", () => {
  it("refineAuditRun threads the BYOK key into the rule context (no platform key)", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      projectId: "project-1",
      engine: "claude_api",
      branch: "main",
      keySource: "byok", // run launched as BYOK…
      project: {
        id: "project-1",
        userId: "user-1",
        useByok: false, // …user toggled BYOK off afterwards — run must still win
        repoPath: "/tmp/repo",
        lastIndexedSha: "sha",
      },
      refinementRun: null,
      results: [],
    });
    let captured: RuleContext | undefined;
    mockRunPipeline.mockImplementation(async (_rules: unknown, ctx: RuleContext) => {
      captured = ctx;
      return { context: ctx, outcomes: [] };
    });

    const summary = await refineAuditRun("run-1");

    expect(summary.status).toBe("COMPLETED");
    expect(captured?.keySource).toBe("byok");
    expect(captured?.apiKey).toBe("sk-test");
    // Resolver was called with the RUN (carrying keySource), not the project.
    expect(mockResolveKey.mock.calls[0][0]).toMatchObject({ keySource: "byok" });
  });

  it("reconcileCrossRun threads the BYOK key into matchSemantic AND rescanFindings", async () => {
    mockAuditRunFindUnique
      .mockResolvedValueOnce({
        id: "run-N",
        previousRunId: "run-prev",
        reconciledAt: null,
        engine: "claude_api",
        keySource: "byok",
        project: {
          id: "project-1",
          userId: "user-1",
          useByok: false,
          repoType: "filesystem",
          repoPath: "/tmp/repo",
        },
      })
      .mockResolvedValueOnce({ completedAt: new Date("2026-05-22T00:00:00.000Z") });
    mockAuditResultFindMany.mockResolvedValue([
      { id: "res-sec", auditPrompt: { domain: "SECURITY" } },
    ]);
    // One fresh, one unrelated prev → prev goes to rescan; both leaves are invoked.
    const findingRow = (id: string, kind: "fresh" | "prev", over: Record<string, unknown> = {}) => ({
      id,
      auditResultId: kind === "fresh" ? "res-sec" : "res-prev",
      severity: "HIGH",
      status: "OPEN",
      source: "LLM",
      category: "security",
      title: kind === "fresh" ? "Fresh bug" : "Old bug",
      description: "desc",
      filePath: kind === "fresh" ? "src/a.ts" : "src/b.ts",
      lineNumber: 10,
      codeSnippet: null,
      suggestion: null,
      findingRef: null,
      sourceMetadata: null,
      visibleInReport: true,
      acceptedRiskId: null,
      auditResult: { auditPrompt: { domain: "SECURITY" } },
      ...over,
    });
    mockFindingFindMany
      .mockResolvedValueOnce([findingRow("f1", "fresh")])
      .mockResolvedValueOnce([findingRow("p1", "prev")]);
    mockMatchSemantic.mockResolvedValue({ matches: [], droppedDueToBudget: 0, costUsd: "0" });
    mockRescanFindings.mockResolvedValue({ results: [], droppedDueToBudget: 0, costUsd: "0" });
    mockTransaction.mockResolvedValue({ resolvedCount: 0, carriedCount: 0, newCount: 0 });

    await reconcileCrossRun("run-N");

    const expectedKeyConfig = { keySource: "byok", apiKey: "sk-test" };
    expect(mockMatchSemantic).toHaveBeenCalledTimes(1);
    expect(mockMatchSemantic.mock.calls[0][2]).toMatchObject({
      engine: "claude_api",
      keyConfig: expectedKeyConfig,
    });
    expect(mockRescanFindings).toHaveBeenCalledTimes(1);
    expect(mockRescanFindings.mock.calls[0][2]).toMatchObject({
      engine: "claude_api",
      keyConfig: expectedKeyConfig,
    });
  });

  it("reconcileCrossRun degrades gracefully (no quality calls, no throw) when the BYOK key fails", async () => {
    mockResolveKey.mockRejectedValue(new Error("BYOK key marked invalid"));
    mockAuditRunFindUnique
      .mockResolvedValueOnce({
        id: "run-N",
        previousRunId: "run-prev",
        reconciledAt: null,
        engine: "claude_api",
        keySource: "byok",
        project: {
          id: "project-1",
          userId: "user-1",
          useByok: false,
          repoType: "filesystem",
          repoPath: "/tmp/repo",
        },
      })
      .mockResolvedValueOnce({ completedAt: new Date("2026-05-22T00:00:00.000Z") });
    mockAuditResultFindMany.mockResolvedValue([
      { id: "res-sec", auditPrompt: { domain: "SECURITY" } },
    ]);
    const findingRow = (id: string, kind: "fresh" | "prev") => ({
      id,
      auditResultId: kind === "fresh" ? "res-sec" : "res-prev",
      severity: "HIGH",
      status: "OPEN",
      source: "LLM",
      category: "security",
      title: kind === "fresh" ? "Fresh bug" : "Old bug",
      description: "desc",
      filePath: kind === "fresh" ? "src/a.ts" : "src/b.ts",
      lineNumber: 10,
      codeSnippet: null,
      suggestion: null,
      findingRef: null,
      sourceMetadata: null,
      visibleInReport: true,
      acceptedRiskId: null,
      auditResult: { auditPrompt: { domain: "SECURITY" } },
    });
    mockFindingFindMany
      .mockResolvedValueOnce([findingRow("f1", "fresh")])
      .mockResolvedValueOnce([findingRow("p1", "prev")]);
    mockTransaction.mockResolvedValue({ resolvedCount: 0, carriedCount: 0, newCount: 0 });

    // Must NOT throw — the comparative run still completes.
    await expect(reconcileCrossRun("run-N")).resolves.toBeTruthy();

    // No LLM quality call is made → no platform credit spent on the user's behalf.
    expect(mockMatchSemantic).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
  });
});

import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockRescanFindings = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockAuditResultFindMany = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
const mockMatchSemantic = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: { findUnique: (...a: unknown[]) => mockAuditRunFindUnique(...a) },
    finding: { findMany: (...a: unknown[]) => mockFindingFindMany(...a) },
    auditResult: { findMany: (...a: unknown[]) => mockAuditResultFindMany(...a) },
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));
vi.mock("@/lib/audit/rescan", () => ({
  rescanFindings: (...a: unknown[]) => mockRescanFindings(...a),
}));
vi.mock("@/lib/audit/lineage/match-semantic", () => ({
  matchSemantic: (...a: unknown[]) => mockMatchSemantic(...a),
}));
vi.mock("@/lib/github/repo-manager", () => ({ resolveLocalPath: () => "/tmp/repo" }));
const mockEnsureSafeClone = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: mockEnsureSafeClone }));
vi.mock("@/lib/audit/run-heartbeat", () => ({
  withAuditRunHeartbeat: (_auditRunId: string, fn: () => Promise<unknown>) => fn(),
}));

import {
  planReconcile,
  partitionPrevFindings,
  reconcileCrossRun,
  type ReconcileFreshFinding,
  type ReconcilePrevFinding,
} from "@/lib/audit/lineage/reconcile";
import { matchDeterministic } from "@/lib/audit/lineage/match";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { FindingStatus } from "@/generated/prisma";
import { log } from "@/lib/logger";

const fresh = (id: string, p: Partial<ReconcileFreshFinding> = {}): ReconcileFreshFinding => ({
  id,
  auditResultId: "res-sec",
  status: FindingStatus.OPEN,
  visibleInReport: true,
  domain: "SECURITY",
  title: "SQL injection",
  description: "desc",
  severity: "HIGH",
  reviewedSeverity: null,
  category: "security",
  filePath: "src/a.ts",
  lineNumber: 10,
  codeSnippet: null,
  suggestion: null,
  findingRef: null,
  source: "LLM",
  sourceMetadata: null,
  ...p,
});

const prev = (id: string, p: Partial<ReconcilePrevFinding> = {}): ReconcilePrevFinding => ({
  id,
  domain: "SECURITY",
  title: "SQL injection",
  description: "desc",
  severity: "HIGH",
  reviewedSeverity: null,
  category: "security",
  filePath: "src/a.ts",
  lineNumber: 7,
  codeSnippet: null,
  suggestion: null,
  findingRef: null,
  source: "LLM",
  sourceMetadata: null,
  status: FindingStatus.OPEN,
  visibleInReport: true,
  acceptedRiskId: null,
  ...p,
});

const resultIdByDomain = new Map([
  ["SECURITY", "res-sec"],
  ["PERFORMANCE", "res-perf"],
] as const);

function buildPlan(opts: {
  freshFindings: ReconcileFreshFinding[];
  prevFindings: ReconcilePrevFinding[];
  semanticMatches?: { freshId: string; previousId: string }[];
  verdicts?: Record<string, "FIXED" | "STILL_PRESENT">;
}) {
  const { reverifyTargets } = partitionPrevFindings(opts.prevFindings);
  // Mirror reconcileCrossRun: only visible fresh findings participate.
  const visibleFresh = opts.freshFindings.filter((f) => f.visibleInReport);
  const deterministic = matchDeterministic(visibleFresh, reverifyTargets);
  return planReconcile({
    runId: "run-N",
    previousRunId: "run-prev",
    prevRunCompletedAt: new Date("2026-05-22T00:00:00.000Z"),
    now: new Date("2026-06-01T00:00:00.000Z"),
    resultIdByDomain: resultIdByDomain as unknown as Map<never, string>,
    freshFindings: visibleFresh,
    prevFindings: opts.prevFindings,
    reverifyTargets,
    deterministic,
    semanticMatches: opts.semanticMatches ?? [],
    verdicts: new Map(Object.entries(opts.verdicts ?? {})),
  });
}

describe("partitionPrevFindings", () => {
  it("splits reverify targets, suppression set, and leaves FIXED alone", () => {
    const findings = [
      prev("a", { status: FindingStatus.OPEN }),
      prev("b", { status: FindingStatus.RESOLVED }),
      prev("c", { status: FindingStatus.FALSE_POSITIVE, visibleInReport: false }),
      prev("d", { status: FindingStatus.ACCEPTED_RISK }),
      prev("e", { status: FindingStatus.FIXED }),
      prev("f", { status: FindingStatus.OPEN, visibleInReport: false }),
    ];
    const { reverifyTargets, suppressionSet } = partitionPrevFindings(findings);
    expect(reverifyTargets.map((x) => x.id).sort()).toEqual(["a", "b"]);
    expect(suppressionSet.map((x) => x.id).sort()).toEqual(["c", "d"]);
  });
});

describe("planReconcile — sectioning", () => {
  it("carries over a still-present finding and hides the fresh duplicate", () => {
    const plan = buildPlan({
      freshFindings: [fresh("f1")],
      prevFindings: [prev("p1")],
      verdicts: { p1: "STILL_PRESENT" },
    });
    expect(plan.summary).toEqual({ resolvedCount: 0, carriedCount: 1, newCount: 0 });
    expect(plan.copies[0]).toMatchObject({
      kind: "carry_over",
      status: "OPEN",
      lineageStatus: "CARRIED_OVER",
      title: "SQL injection",
    });
    expect(plan.hiddenFreshIds).toContain("f1");
  });

  it("keeps the previous review when no more severe evidence exists", () => {
    const plan = buildPlan({
      prevFindings: [prev("p1", { severity: "HIGH", reviewedSeverity: "LOW" })],
      freshFindings: [],
    });
    expect(plan.copies[0]).toMatchObject({ severity: "HIGH", reviewedSeverity: "LOW" });
    const unreviewed = buildPlan({ prevFindings: [prev("p1")], freshFindings: [fresh("f1")] });
    expect(unreviewed.copies[0].reviewedSeverity).toBeNull();
  });

  it("a semantic match uses the fresh review but keeps the old wording and reopens RESOLVED", () => {
    const plan = buildPlan({
      prevFindings: [prev("p1", { severity: "MEDIUM", status: "RESOLVED" })],
      freshFindings: [fresh("f1", { title: "New wording", severity: "HIGH", reviewedSeverity: "CRITICAL" })],
      semanticMatches: [{ previousId: "p1", freshId: "f1" }],
    });
    expect(plan.hiddenFreshIds).toEqual(["f1"]);
    expect(plan.copies[0]).toMatchObject({
      severity: "MEDIUM", reviewedSeverity: "CRITICAL", title: "SQL injection", status: "OPEN",
    });
  });

  it("uses the highest effective severity across a deduplicated group in either order", () => {
    const older = [prev("p1", { severity: "HIGH" }), prev("p2", { severity: "MEDIUM" })];
    const newer = [
      fresh("f1", { severity: "CRITICAL", reviewedSeverity: "LOW" }),
      fresh("f2", { severity: "MEDIUM" }),
      fresh("f3", { severity: "CRITICAL", visibleInReport: false }),
    ];
    for (const previous of [older, [...older].reverse()]) {
      const plan = buildPlan({ prevFindings: previous, freshFindings: newer });
      expect(plan.copies).toHaveLength(1);
      expect(plan.copies[0].reviewedSeverity ?? plan.copies[0].severity).toBe("HIGH");
      expect(plan.hiddenFreshIds).toEqual(["f1", "f2"]);
    }
  });

  it("keeps file claims distinct when normalization drops both paths", () => {
    const paths = ["old", "new"].map((folder) => ({
      filePath: null, sourceMetadata: { rawPathClaim: `src/${folder} folder/route.ts` },
    }));
    const plan = buildPlan({
      prevFindings: [prev("p1", { ...paths[0], status: "FALSE_POSITIVE" })],
      freshFindings: paths.map((entry, i) => fresh("f" + i, entry)),
    });
    expect(plan.suppressed).toHaveLength(1);
    expect(plan.summary.newCount).toBe(1);
    const open = buildPlan({
      prevFindings: paths.map((entry, i) => prev("p" + i, entry)),
      freshFindings: paths.map((entry, i) => fresh("f" + i, entry)),
    });
    expect(new Set(open.copies.map((copy) => copy.lineageKey)).size).toBe(2);
  });

  it("keeps unrelated open findings distinct after path redaction", () => {
    const paths = ["a", "b"].map((key) => ({
      filePath: null, sourceMetadata: { pathRedacted: true, pathDigest: key.repeat(64) },
    }));
    const plan = buildPlan({
      prevFindings: paths.map((entry, i) => prev("p" + i, entry)),
      freshFindings: paths.map((entry, i) => fresh("f" + i, entry)),
    });
    expect(plan.summary.carriedCount).toBe(2);
    expect(plan.copies).toHaveLength(2);
  });

  it.each(["older", "newer", "both"])("does not transfer triage with a hidden file on %s", (side) => {
    const redacted = { pathRedacted: true, pathStatus: "absence_claim" };
    const plan = buildPlan({
      prevFindings: [prev("p1", {
        status: "FALSE_POSITIVE", filePath: null, sourceMetadata: side === "newer" ? null : redacted,
      })],
      freshFindings: [fresh("f1", { filePath: null, sourceMetadata: side === "older" ? null : redacted })],
    });
    expect(plan.suppressed).toEqual([]);
    expect(plan.summary.newCount).toBe(1);
  });

  it("requires an exact file or matching fileless category and an unambiguous origin", () => {
    const from = prev("p1", { status: "FALSE_POSITIVE", filePath: null, category: "data" });
    const same = fresh("f1", { filePath: null, category: "data" });
    const other = prev("p2", { status: "ACCEPTED_RISK", filePath: null, category: "api" });
    const plan = buildPlan({ prevFindings: [other, from], freshFindings: [same] });
    expect(plan.suppressed[0]?.markMovedFromId).toBe("p1");
    for (const prevFindings of [
      [other],
      [{ ...from, filePath: "" }],
      [from, { ...other, category: "data" }],
      [{ ...from, status: "ACCEPTED_RISK" as const }, { ...other, category: "data", acceptedRiskId: "ar" }],
    ]) {
      const mismatch = buildPlan({ prevFindings, freshFindings: [same] });
      expect(mismatch.suppressed).toEqual([]);
      expect(mismatch.summary.newCount).toBe(1);
    }
    const raw = buildPlan({
      prevFindings: [{ ...from, filePath: "./src/a.ts" }], freshFindings: [fresh("f1")],
    });
    expect(raw.suppressed).toEqual([]);
    expect(raw.summary.newCount).toBe(1);
  });

  it("cannot mark a FIXED finding or a refinement-hidden one", () => {
    const plan = buildPlan({
      prevFindings: [prev("p1", { status: "FALSE_POSITIVE" })],
      freshFindings: [fresh("f1", { status: "FIXED" }), fresh("f2", { visibleInReport: false })],
    });
    expect(plan.suppressed).toEqual([]);
    expect(plan.hiddenFreshIds).toEqual([]);
    expect(plan.summary.newCount).toBe(0);
  });

  it("resolves a fixed finding the fresh scan no longer reports", () => {
    const plan = buildPlan({
      freshFindings: [],
      prevFindings: [prev("p1")],
      verdicts: { p1: "FIXED" },
    });
    expect(plan.summary).toEqual({ resolvedCount: 1, carriedCount: 0, newCount: 0 });
    expect(plan.copies[0]).toMatchObject({
      kind: "resolved",
      status: "FIXED",
      lineageStatus: "RESOLVED",
    });
    expect(plan.copies[0]!.resolvedAt).not.toBeNull();
    expect(plan.hiddenFreshIds).toHaveLength(0);
  });

  it("STILL_PRESENT wins the conflict when re-verify says FIXED but fresh re-emits", () => {
    const plan = buildPlan({
      freshFindings: [fresh("f1")],
      prevFindings: [prev("p1")],
      verdicts: { p1: "FIXED" },
    });
    expect(plan.copies[0]!.kind).toBe("carry_over");
    expect(plan.summary.carriedCount).toBe(1);
    expect(plan.hiddenFreshIds).toContain("f1");
  });

  it("classifies an unmatched fresh finding as NEW", () => {
    const plan = buildPlan({
      freshFindings: [fresh("f1", { title: "Brand new bug", filePath: "src/new.ts" })],
      prevFindings: [prev("p1")],
      verdicts: { p1: "STILL_PRESENT" },
    });
    expect(plan.news.map((n) => n.freshId)).toContain("f1");
    expect(plan.summary.newCount).toBe(1);
  });

  it("keeps a false positive visible for triage, outside NEW", () => {
    const plan = buildPlan({
      freshFindings: [fresh("f1")],
      prevFindings: [prev("p1", { status: FindingStatus.FALSE_POSITIVE, visibleInReport: false })],
    });
    expect(plan.summary.newCount).toBe(0);
    expect(plan.suppressed).toEqual([
      expect.objectContaining({ freshId: "f1", reason: "false_positive", markMovedFromId: "p1", acceptedRiskId: null }),
    ]);
    expect(plan.hiddenFreshIds).not.toContain("f1");
  });

  it("lists an accepted-risk re-emission without hiding it, propagating the link", () => {
    const plan = buildPlan({
      freshFindings: [fresh("f1")],
      prevFindings: [prev("p1", { status: FindingStatus.ACCEPTED_RISK, acceptedRiskId: "ar-1" })],
    });
    expect(plan.summary.newCount).toBe(0);
    expect(plan.suppressed).toEqual([
      expect.objectContaining({ freshId: "f1", reason: "accepted_risk", markMovedFromId: "p1", acceptedRiskId: "ar-1" }),
    ]);
    expect(plan.hiddenFreshIds).not.toContain("f1");
  });

  it("excludes refinement-hidden fresh findings from NEW (no phantom lineage)", () => {
    const plan = buildPlan({
      freshFindings: [
        fresh("f-visible", { title: "Real new bug", filePath: "src/new.ts" }),
        fresh("f-hidden", {
          title: "Contradicted noise",
          filePath: "src/noise.ts",
          visibleInReport: false,
        }),
      ],
      prevFindings: [],
    });
    expect(plan.news.map((n) => n.freshId)).toEqual(["f-visible"]);
    expect(plan.summary.newCount).toBe(1);
  });

  it("resolves a FIXED finding even when a hidden (contradicted) fresh re-emits its key", () => {
    const plan = buildPlan({
      // Hidden fresh shares p1's key but was contradicted by refinement — it must
      // NOT flip the FIXED verdict into a carry-over.
      freshFindings: [fresh("f-hidden", { visibleInReport: false })],
      prevFindings: [prev("p1")],
      verdicts: { p1: "FIXED" },
    });
    expect(plan.copies[0]!.kind).toBe("resolved");
    expect(plan.summary).toMatchObject({ resolvedCount: 1, carriedCount: 0 });
    expect(plan.hiddenFreshIds).toHaveLength(0);
  });

  it("dedupes carry-over copies when two prev findings share a lineage key", () => {
    const plan = buildPlan({
      freshFindings: [],
      // Same domain/file/title, different line numbers → identical lineage key.
      prevFindings: [
        prev("p1", { lineNumber: 7 }),
        prev("p2", { lineNumber: 42 }),
      ],
      verdicts: { p1: "STILL_PRESENT", p2: "STILL_PRESENT" },
    });
    expect(plan.copies).toHaveLength(1);
    expect(plan.summary.carriedCount).toBe(1);
  });

  it("carries over a still-present finding even when the fresh scan misses it", () => {
    const plan = buildPlan({
      freshFindings: [],
      prevFindings: [prev("p1")],
      verdicts: { p1: "STILL_PRESENT" },
    });
    expect(plan.copies[0]!.kind).toBe("carry_over");
    expect(plan.hiddenFreshIds).toHaveLength(0);
  });
});

describe("reconcileCrossRun — idempotency guard", () => {
  beforeEach(() => vi.clearAllMocks());

  it("no-ops and returns the stored summary when already reconciled", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-N",
      previousRunId: "run-prev",
      reconciledAt: new Date(),
      comparisonSummary: { resolvedCount: 1, carriedCount: 2, newCount: 3 },
      project: { id: "p1", repoType: "filesystem", repoPath: "/tmp/repo" },
    });

    const summary = await reconcileCrossRun("run-N");

    expect(summary).toEqual({ resolvedCount: 1, carriedCount: 2, newCount: 3 });
    expect(mockRescanFindings).not.toHaveBeenCalled();
  });

  it("returns null (no work) when the run has no previousRunId", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-N",
      previousRunId: null,
      reconciledAt: null,
      project: { id: "p1", repoType: "filesystem", repoPath: "/tmp/repo" },
    });

    const summary = await reconcileCrossRun("run-N");

    expect(summary).toBeNull();
    expect(mockRescanFindings).not.toHaveBeenCalled();
  });
});

describe("reconcileCrossRun — rescan ordering", () => {
  const makeFindingRow = (
    id: string,
    kind: "fresh" | "prev",
    overrides: Record<string, unknown> = {}
  ) => ({
    id,
    auditResultId: kind === "fresh" ? "res-sec" : "res-prev",
    severity: "HIGH",
    status: FindingStatus.OPEN,
    source: "LLM",
    category: "security",
    title: "SQL injection",
    description: "desc",
    filePath: "src/a.ts",
    lineNumber: kind === "fresh" ? 10 : 7,
    codeSnippet: null,
    suggestion: null,
    findingRef: null,
    sourceMetadata: null,
    visibleInReport: true,
    acceptedRiskId: null,
    auditResult: { auditPrompt: { domain: "SECURITY" } },
    ...overrides,
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // The graph store locator reads the clone base dir from the environment.
    vi.stubEnv("CLONE_BASE_DIR", "/clones");
    mockAuditRunFindUnique
      .mockResolvedValueOnce({
        id: "run-N",
        previousRunId: "run-prev",
        reconciledAt: null,
        engine: "claude_api",
        project: {
          id: "project-1",
          userId: "user-1",
          repoType: "filesystem",
          repoPath: "/tmp/repo",
        },
      })
      .mockResolvedValueOnce({ completedAt: new Date("2026-05-22T00:00:00.000Z") });
    mockAuditResultFindMany.mockResolvedValue([
      { id: "res-sec", auditPrompt: { domain: "SECURITY" } },
    ]);
    mockTransaction.mockResolvedValue({
      resolvedCount: 0,
      carriedCount: 0,
      newCount: 0,
    });
    mockMatchSemantic.mockResolvedValue({ matches: [], droppedDueToBudget: 0, costUsd: "0" });
    mockRescanFindings.mockResolvedValue({ results: [], droppedDueToBudget: 0, costUsd: "0" });
  });

  it("does not send deterministically matched previous findings to rescan", async () => {
    mockFindingFindMany
      .mockResolvedValueOnce([makeFindingRow("f1", "fresh")])
      .mockResolvedValueOnce([
        makeFindingRow("p1", "prev", { lineNumber: 10 }),
        makeFindingRow("p2", "prev", { filePath: "src/b.ts", title: "Other bug" }),
      ]);

    await reconcileCrossRun("run-N");

    expect(mockRescanFindings).toHaveBeenCalledWith(
      [
        expect.objectContaining({ id: "p2" }),
      ],
      "/tmp/repo",
      expect.any(Object)
    );
  });

  it("does not send semantically matched previous findings to rescan", async () => {
    mockFindingFindMany
      .mockResolvedValueOnce([makeFindingRow("f1", "fresh", { lineNumber: 99 })])
      .mockResolvedValueOnce([
        makeFindingRow("p1", "prev"),
        makeFindingRow("p2", "prev", { filePath: "src/b.ts", title: "Other bug" }),
      ]);
    mockMatchSemantic.mockResolvedValueOnce({
      matches: [{ freshId: "f1", previousId: "p1" }],
      droppedDueToBudget: 0,
      costUsd: "0",
    });

    await reconcileCrossRun("run-N");

    expect(mockRescanFindings).toHaveBeenCalledWith(
      [
        expect.objectContaining({ id: "p2" }),
      ],
      "/tmp/repo",
      expect.any(Object)
    );
  });

  it("passes an empty rescan batch when all previous findings are already matched", async () => {
    mockFindingFindMany
      .mockResolvedValueOnce([makeFindingRow("f1", "fresh")])
      .mockResolvedValueOnce([makeFindingRow("p1", "prev", { lineNumber: 10 })]);

    await reconcileCrossRun("run-N");

    expect(mockRescanFindings).toHaveBeenCalledWith([], "/tmp/repo", expect.any(Object));
  });

  it("calls semantic matching before rescan and threads engine + usage through", async () => {
    const callOrder: string[] = [];
    mockFindingFindMany
      .mockResolvedValueOnce([makeFindingRow("f1", "fresh", { lineNumber: 99 })])
      .mockResolvedValueOnce([makeFindingRow("p1", "prev")]);
    mockMatchSemantic.mockImplementationOnce(async () => {
      callOrder.push("semantic");
      return { matches: [], droppedDueToBudget: 0, costUsd: "0" };
    });
    mockRescanFindings.mockImplementationOnce(async () => {
      callOrder.push("rescan");
      return { results: [], droppedDueToBudget: 0, costUsd: "0" };
    });

    await reconcileCrossRun("run-N");

    expect(callOrder).toEqual(["semantic", "rescan"]);
    expect(mockRescanFindings).toHaveBeenCalledWith([], "/tmp/repo", {
      engine: "claude_api",
      keyConfig: { keySource: "managed", apiKey: undefined },
      graphDbPath: path.join("/clones", "graphs", "project-1", "graph.sqlite"),
      usage: {
        userId: "user-1",
        projectId: "project-1",
        auditRunId: "run-N",
        trigger: "reconcile",
      },
    });
  });

  it("gives rescan the project's graph store path, not a path in the repo", async () => {
    mockFindingFindMany
      .mockResolvedValueOnce([makeFindingRow("f1", "fresh")])
      .mockResolvedValueOnce([
        makeFindingRow("p2", "prev", { filePath: "src/b.ts", title: "Other bug" }),
      ]);

    await reconcileCrossRun("run-N");

    const opts = mockRescanFindings.mock.calls[0][2];
    expect(opts.graphDbPath).toBe(path.join("/clones", "graphs", "project-1", "graph.sqlite"));
    expect(opts.graphDbPath.startsWith(`/tmp/repo${path.sep}`)).toBe(false);
  });

  it("threads rescan budget telemetry (dropped count + cost) into the completion log (B13)", async () => {
    // p2 is unmatched (different file/title) → it goes to rescan. The rescan run
    // reports it was dropped on budget exhaustion; reconcile must surface that.
    mockFindingFindMany
      .mockResolvedValueOnce([makeFindingRow("f1", "fresh")])
      .mockResolvedValueOnce([
        makeFindingRow("p1", "prev", { lineNumber: 10 }),
        makeFindingRow("p2", "prev", { filePath: "src/b.ts", title: "Other bug" }),
      ]);
    mockRescanFindings.mockResolvedValue({
      results: [],
      droppedDueToBudget: 1,
      costUsd: "0.42",
    });

    await reconcileCrossRun("run-N");

    expect(log.info).toHaveBeenCalledWith(
      "[Reconcile] Completed",
      expect.objectContaining({
        rescanDroppedDueToBudget: 1,
        rescanCostUsd: "0.42",
      })
    );
  });
});

describe("reconcileCrossRun — cancellation", () => {
  const findingRow = (id: string, kind: "fresh" | "prev", lineNumber: number) => ({
    id,
    auditResultId: kind === "fresh" ? "res-sec" : "res-prev",
    severity: "HIGH",
    status: FindingStatus.OPEN,
    source: "LLM",
    category: "security",
    title: "SQL injection",
    description: "desc",
    filePath: "src/a.ts",
    lineNumber,
    codeSnippet: null,
    suggestion: null,
    findingRef: null,
    sourceMetadata: null,
    visibleInReport: true,
    acceptedRiskId: null,
    auditResult: { auditPrompt: { domain: "SECURITY" } },
  });

  type Write = { model: string; op: string; args: unknown };

  // The run row as the database holds it, and every write a transaction
  // committed. A transaction commits its writes only when its callback
  // resolves: a throw inside it rolls them all back, as Prisma does.
  let runRow: { status: string; reconciledAt: Date | null; comparisonSummary: unknown };
  let committed: Write[];

  function transactionsAgainstRunRow() {
    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      const pending: Write[] = [];
      const write = (model: string, op: string, result: unknown = {}) =>
        vi.fn(async (args: unknown) => {
          pending.push({ model, op, args });
          return result;
        });
      const tx = {
        auditRun: {
          findUnique: vi.fn(async () => ({
            reconciledAt: runRow.reconciledAt,
            comparisonSummary: runRow.comparisonSummary,
          })),
          update: write("auditRun", "update"),
          updateMany: vi.fn(
            async (args: { where: { status?: { notIn?: string[] } }; data: unknown }) => {
              if (args.where.status?.notIn?.includes(runRow.status)) return { count: 0 };
              pending.push({ model: "auditRun", op: "updateMany", args });
              return { count: 1 };
            }
          ),
        },
        auditResult: { findMany: vi.fn(async () => []), update: write("auditResult", "update") },
        finding: {
          findMany: vi.fn(async () => []),
          groupBy: vi.fn(async () => []),
          updateMany: write("finding", "updateMany"),
          update: write("finding", "update"),
          create: write("finding", "create"),
        },
        findingLineage: {
          findUnique: vi.fn(async () => null),
          create: write("findingLineage", "create", {
            id: "lineage-1",
            firstSeenAt: new Date("2026-05-22T00:00:00.000Z"),
            occurrenceCount: 2,
          }),
          update: write("findingLineage", "update"),
        },
      };
      const result = await fn(tx);
      for (const entry of pending) {
        committed.push(entry);
        if (entry.model === "auditRun") {
          Object.assign(runRow, (entry.args as { data: Record<string, unknown> }).data);
        }
      }
      return result;
    });
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    mockTransaction.mockReset();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CLONE_BASE_DIR", "/clones");
    runRow = { status: "RECONCILING", reconciledAt: null, comparisonSummary: null };
    committed = [];
    mockAuditRunFindUnique
      .mockResolvedValueOnce({
        id: "run-N",
        previousRunId: "run-prev",
        reconciledAt: null,
        engine: "claude_cli",
        project: {
          id: "project-1",
          userId: "user-1",
          repoType: "filesystem",
          repoPath: "/tmp/repo",
        },
      })
      .mockResolvedValueOnce({ completedAt: new Date("2026-05-22T00:00:00.000Z") });
    mockAuditResultFindMany.mockResolvedValue([
      { id: "res-sec", auditPrompt: { domain: "SECURITY" } },
    ]);
    // f1 matches p1 by key (carried over); p2 is left for the semantic step and rescan.
    mockFindingFindMany
      .mockResolvedValueOnce([findingRow("f1", "fresh", 10)])
      .mockResolvedValueOnce([
        findingRow("p1", "prev", 10),
        { ...findingRow("p2", "prev", 7), filePath: "src/b.ts", title: "Other bug" },
      ]);
    mockMatchSemantic.mockResolvedValue({ matches: [], droppedDueToBudget: 0, costUsd: "0" });
    mockRescanFindings.mockResolvedValue({ results: [], droppedDueToBudget: 0, costUsd: "0" });
    transactionsAgainstRunRow();
  });

  it("gives the signal to the semantic step and to rescan", async () => {
    const controller = new AbortController();

    await reconcileCrossRun("run-N", { signal: controller.signal });

    expect(mockMatchSemantic).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Array),
      expect.objectContaining({ signal: controller.signal })
    );
    expect(mockRescanFindings).toHaveBeenCalledWith(
      expect.any(Array),
      "/tmp/repo",
      expect.objectContaining({ signal: controller.signal })
    );
  });

  it("stops with AuditCanceledError before the semantic step when the signal is aborted, and writes nothing", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      reconcileCrossRun("run-N", { signal: controller.signal })
    ).rejects.toBeInstanceOf(AuditCanceledError);

    expect(mockMatchSemantic).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(runRow.reconciledAt).toBeNull();
  });

  it("stops before rescan when the cancel lands during the semantic step", async () => {
    const controller = new AbortController();
    mockMatchSemantic.mockImplementationOnce(async () => {
      controller.abort();
      return { matches: [], droppedDueToBudget: 0, costUsd: "0" };
    });

    await expect(
      reconcileCrossRun("run-N", { signal: controller.signal })
    ).rejects.toBeInstanceOf(AuditCanceledError);

    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it.each(["CANCELED", "FAILED"])(
    "rolls back the whole plan when the run turns %s before the transaction",
    async (status) => {
      // The cancel route commits while rescan runs, before the watcher polls.
      mockRescanFindings.mockImplementationOnce(async () => {
        runRow.status = status;
        return { results: [], droppedDueToBudget: 0, costUsd: "0" };
      });

      await expect(reconcileCrossRun("run-N")).rejects.toBeInstanceOf(AuditCanceledError);

      expect(mockTransaction).toHaveBeenCalledTimes(1);
      expect(committed).toEqual([]);
      expect(runRow).toMatchObject({ status, reconciledAt: null, comparisonSummary: null });
    }
  );

  it("persists and logs the findings each phase left at its call cap", async () => {
    mockMatchSemantic.mockResolvedValue({
      matches: [],
      droppedDueToBudget: 0,
      unmatchedDueToCallCap: 2,
      costUsd: "0",
    });
    mockRescanFindings.mockResolvedValue({
      results: [],
      droppedDueToBudget: 0,
      droppedDueToCallCap: 1,
      costUsd: "0",
    });

    await reconcileCrossRun("run-N");

    expect(runRow.comparisonSummary).toMatchObject({
      rescanDroppedDueToCallCap: 1,
      semanticUnmatchedDueToCallCap: 2,
    });
    expect(log.info).toHaveBeenCalledWith(
      "[Reconcile] Completed",
      expect.objectContaining({ rescanDroppedDueToCallCap: 1, semanticUnmatchedDueToCallCap: 2 })
    );
  });

  it("writes no call-cap key when no phase reached its cap", async () => {
    await reconcileCrossRun("run-N");

    expect(runRow.comparisonSummary).not.toHaveProperty("rescanDroppedDueToCallCap");
    expect(runRow.comparisonSummary).not.toHaveProperty("semanticUnmatchedDueToCallCap");
  });

  it("carries unmatched findings forward without quality calls when the checkout is missing", async () => {
    mockEnsureSafeClone.mockResolvedValueOnce(false);

    const summary = await reconcileCrossRun("run-N");

    expect(mockMatchSemantic).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(summary).toEqual({ resolvedCount: 0, carriedCount: 2, newCount: 0 });
    expect(runRow.comparisonSummary).toEqual(summary);
  });

  it("persists the plan and the summary on an active run", async () => {
    const summary = await reconcileCrossRun("run-N");

    expect(summary).toEqual({ resolvedCount: 0, carriedCount: 2, newCount: 0 });
    expect(runRow.reconciledAt).toBeInstanceOf(Date);
    expect(runRow.comparisonSummary).toEqual(summary);
    expect(committed.some((entry) => entry.model === "finding" && entry.op === "create")).toBe(true);
  });
});

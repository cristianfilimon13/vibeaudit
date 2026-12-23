import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";

// The seam between the re-check route and the rescan. The route refuses a
// re-check before any work when it does not fit the cost cap of the instance
// key or the rescan call cap; the rescan sends one model call per batch and
// stops at the call cap. Each side has its own tests against a mock of the
// other. Here they run together: the real `rescanFindings` and its batching,
// the real `assertWithinCap` and the real payer resolution
// (`resolveClaudeKeyForRun`). Only the model call, the database reads, the lock
// and the copy of the code are stubbed.

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn() },
}));

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

// The model. It answers STILL_PRESENT for every finding id in the prompt, so a
// finding the rescan sent always comes back with a verdict.
const mockSendQualityPrompt = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...a: unknown[]) => mockSendQualityPrompt(...a),
}));

vi.mock("@/lib/usage/record", () => ({ recordUsage: vi.fn() }));

vi.mock("@/lib/audit/graph/query", () => ({
  queryGraphStore: vi.fn(),
  GraphDbNotFoundError: class GraphDbNotFoundError extends Error {},
}));

const mockApplyVerificationResults = vi.hoisted(() => vi.fn());
vi.mock("@/lib/findings/bulk-actions", () => ({
  applyVerificationResults: (...a: unknown[]) => mockApplyVerificationResults(...a),
}));

vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn(async () => null),
}));

const QUALITY_MODEL = "claude-haiku-4-5-20251001";
const DEFAULT_RESCAN_MAX_CALLS = 50;
const mockEnv = vi.hoisted(() => ({ rescanMaxCalls: 50 }));
vi.mock("@/lib/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...original,
    validateEnv: () => ({
      RATE_LIMIT_RECHECK_PER_MIN: 5,
      CLONE_BASE_DIR: "/clones",
      AUDIT_QUALITY_MODEL: QUALITY_MODEL,
      AUDIT_RECONCILE_RESCAN_BUDGET_USD: 0.5,
      AUDIT_RECONCILE_RESCAN_MAX_CALLS: mockEnv.rescanMaxCalls,
    }),
  };
});

const mockAcquireRecheckLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/recheck-lock", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/recheck-lock")>();
  return {
    ...original,
    acquireRecheckLock: (...a: unknown[]) => mockAcquireRecheckLock(...a),
    releaseRecheckLock: vi.fn(async () => undefined),
    startRecheckLockRenewal: vi.fn(() => ({
      signal: new AbortController().signal,
      assertHeld: vi.fn(async () => undefined),
      stop: vi.fn(),
    })),
  };
});

const mockMaterializeFsWorkingCopy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/fs-working-copy", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/repo/fs-working-copy")>();
  return {
    ...original,
    materializeFsWorkingCopy: (...a: unknown[]) => mockMaterializeFsWorkingCopy(...a),
    isGitWorkingCopy: vi.fn(async () => false),
  };
});

const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: { findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a) },
    finding: { findMany: (...a: unknown[]) => mockFindingFindMany(...a) },
    project: { findUnique: (...a: unknown[]) => mockProjectFindUnique(...a) },
    apiUsage: { aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a) },
    user: { findUnique: vi.fn(async () => null) },
  },
}));

import { POST } from "@/app/api/runs/[id]/rescan/route";
import { RESCAN_BATCH_SIZE } from "@/lib/audit/rescan-batches";

const DAY_MS = 24 * 60 * 60 * 1_000;

const project = {
  id: "project-1",
  userId: "user-1",
  useByok: false,
  repoType: "filesystem",
  repoPath: "/tmp/test-repo",
  branch: "main",
  name: "Test",
};

function run(engine: string) {
  return {
    id: "run-1",
    status: "COMPLETED",
    deletedAt: null,
    branch: "main",
    engine,
    engineModel: null,
    keySource: "managed",
    project,
  };
}

function finding(i: number) {
  return {
    id: `f${i}`,
    title: `Finding ${i}`,
    description: "desc",
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    severity: "HIGH",
    findingRef: `H-${i}`,
    sourceMetadata: null,
    status: "RESOLVED",
  };
}

const findings = (n: number) => Array.from({ length: n }, (_, i) => finding(i + 1));

function modelAnswer(prompt: string) {
  const ids = [...prompt.matchAll(/\*\*Finding ID:\*\* (\S+)/g)].map((m) => m[1]);
  return {
    viaCli: true,
    response: {
      content: JSON.stringify({
        results: ids.map((findingId) => ({
          findingId,
          verdict: "STILL_PRESENT",
          confidence: "HIGH",
          reasoning: "The code still matches the finding.",
        })),
      }),
      tokensUsed: 0,
      inputTokens: 1,
      outputTokens: 1,
      model: "cli",
      durationMs: 1,
    },
  };
}

// The project's 30-day cap, and its spend this cycle.
function capOf(capUsd: string, spentUsd: string) {
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(Date.now() - 2 * DAY_MS),
    monthlyUsdCap: new Prisma.Decimal(capUsd),
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: new Prisma.Decimal(spentUsd) } });
}

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makePost = () =>
  new NextRequest("http://localhost/api/runs/run-1/rescan", { method: "POST" });

// The ids of the findings the route handed to the verification step.
function verifiedIds(): string[] {
  expect(mockApplyVerificationResults).toHaveBeenCalledTimes(1);
  const [{ findings: checked, results }] = mockApplyVerificationResults.mock.calls[0] as [
    { findings: Array<{ id: string }>; results: Array<{ findingId: string }> },
  ];
  expect(results.map((r) => r.findingId).sort()).toEqual(checked.map((f) => f.id).sort());
  return checked.map((f) => f.id);
}

function expectNoWork() {
  expect(mockSendQualityPrompt).not.toHaveBeenCalled();
  expect(mockAcquireRecheckLock).not.toHaveBeenCalled();
  expect(mockMaterializeFsWorkingCopy).not.toHaveBeenCalled();
  expect(mockApplyVerificationResults).not.toHaveBeenCalled();
}

let workingCopy: string;

beforeAll(async () => {
  workingCopy = await mkdtemp(path.join(tmpdir(), "rescan-cost-boundary-"));
});

afterAll(async () => {
  await rm(workingCopy, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.rescanMaxCalls = DEFAULT_RESCAN_MAX_CALLS;
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  mockSendQualityPrompt.mockImplementation(async (_system: string, prompt: string) =>
    modelAnswer(prompt)
  );
  mockAcquireRecheckLock.mockResolvedValue({ token: "lock-token", expiresAt: Date.now() + 120_000 });
  mockMaterializeFsWorkingCopy.mockResolvedValue(workingCopy);
  mockAuditRunFindFirst.mockResolvedValue(run("claude_api"));
  mockFindingFindMany.mockResolvedValue(findings(2));
  // A $10 cap with $0.005 spent: a re-check of a few findings fits.
  capOf("10", "0.005");
  mockApplyVerificationResults.mockResolvedValue({
    checked: 0,
    verified: 0,
    regressed: 0,
    partial: 0,
    skipped: 0,
    failed: 0,
    summary: null,
  });
});

describe("POST /api/runs/[id]/rescan — the route and the rescan together", () => {
  describe("who can spend", () => {
    it("answers 401 without a session, before the cap or the model", async () => {
      mockGetAuthSession.mockResolvedValue(null);

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(401);
      expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
      expect(mockProjectFindUnique).not.toHaveBeenCalled();
      expectNoWork();
    });

    it("answers 404 for a run of another user, before the cap or the model", async () => {
      mockGetAuthSession.mockResolvedValue({ user: { id: "user-2" } });
      mockAuditRunFindFirst.mockResolvedValue(null);

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(404);
      // The run is read through its project's owner, so another user's run is
      // never found.
      expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "run-1",
            project: { userId: "user-2", deletedAt: null },
          }),
        })
      );
      expect(mockProjectFindUnique).not.toHaveBeenCalled();
      expect(mockApiUsageAggregate).not.toHaveBeenCalled();
      expectNoWork();
    });
  });

  describe("the cost cap of the instance key", () => {
    it("refuses a re-check over the cap with 402 CAP_EXCEEDED, before any model call", async () => {
      capOf("0.01", "0.005");

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(402);
      expect(await res.json()).toMatchObject({ code: "CAP_EXCEEDED" });
      expectNoWork();
    });

    it("re-checks every finding within the cap, one model call per batch", async () => {
      mockFindingFindMany.mockResolvedValue(findings(RESCAN_BATCH_SIZE + 1));

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      expect(mockProjectFindUnique).toHaveBeenCalled();
      expect(mockSendQualityPrompt).toHaveBeenCalledTimes(2);
      expect(verifiedIds()).toHaveLength(RESCAN_BATCH_SIZE + 1);
    });

    it("does not bound a CLI run, which the cap does not cover, even over the cap", async () => {
      mockAuditRunFindFirst.mockResolvedValue(run("claude_cli"));
      capOf("0.01", "0.005");

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      expect(mockProjectFindUnique).not.toHaveBeenCalled();
      expect(mockApiUsageAggregate).not.toHaveBeenCalled();
      expect(mockSendQualityPrompt).toHaveBeenCalledTimes(1);
      expect(verifiedIds()).toEqual(["f1", "f2"]);
    });
  });

  describe("the rescan call cap, on any engine", () => {
    it("re-checks a request that fills the cap exactly: every finding gets a verdict", async () => {
      mockEnv.rescanMaxCalls = 1;
      mockAuditRunFindFirst.mockResolvedValue(run("claude_cli"));
      mockFindingFindMany.mockResolvedValue(findings(RESCAN_BATCH_SIZE));

      const res = await POST(makePost(), makeCtx("run-1"));

      // The route counts the calls with the rescan's own batching, so a request
      // the route lets through never stops at the cap inside the rescan.
      expect(res.status).toBe(200);
      expect(mockSendQualityPrompt).toHaveBeenCalledTimes(1);
      expect(verifiedIds()).toHaveLength(RESCAN_BATCH_SIZE);
    });

    it.each(["claude_cli", "claude_api"])(
      "refuses a %s request one finding over the cap with 400 recheck_call_cap, before any work",
      async (engine) => {
        mockEnv.rescanMaxCalls = 1;
        mockAuditRunFindFirst.mockResolvedValue(run(engine));
        mockFindingFindMany.mockResolvedValue(findings(RESCAN_BATCH_SIZE + 1));

        const res = await POST(makePost(), makeCtx("run-1"));

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ errors: { code: "recheck_call_cap" } });
        // The call cap is checked before the cost cap: no spend is read.
        expect(mockProjectFindUnique).not.toHaveBeenCalled();
        expectNoWork();
      }
    );
  });
});

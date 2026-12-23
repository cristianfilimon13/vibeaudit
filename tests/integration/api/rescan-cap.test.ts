import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";

// The manual re-check spends the key the run was launched on. On the instance
// key it must fit the project's 30-day cap before the first model call: the cap
// is read through the real `assertWithinCap` and the real payer resolution
// (`resolveClaudeKeyForRun`); only their database reads are stubbed.

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

// The model call. A refused re-check never reaches it.
const mockRescanFindings = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/rescan", () => ({
  rescanFindings: (...a: unknown[]) => mockRescanFindings(...a),
}));

const mockApplyVerificationResults = vi.hoisted(() => vi.fn());
vi.mock("@/lib/findings/bulk-actions", () => ({
  applyVerificationResults: (...a: unknown[]) => mockApplyVerificationResults(...a),
}));

const mockEnforceUserRateLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: (...a: unknown[]) => mockEnforceUserRateLimit(...a),
}));

// The quality model is not the default model, so the estimate shows which
// model the re-check is priced on.
const QUALITY_MODEL = "claude-haiku-4-5-20251001";
// The rescan call cap is the shipped default unless a case lowers it.
const DEFAULT_RESCAN_MAX_CALLS = 50;
const mockEnv = vi.hoisted(() => ({ rescanMaxCalls: 50 }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    RATE_LIMIT_RECHECK_PER_MIN: 5,
    CLONE_BASE_DIR: "/clones",
    AUDIT_QUALITY_MODEL: QUALITY_MODEL,
    AUDIT_RECONCILE_RESCAN_MAX_CALLS: mockEnv.rescanMaxCalls,
  }),
}));

// OpenRouter prices come from OpenRouter's model list; only that read is stubbed.
const mockComputeOpenRouterCost = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/openrouter-pricing", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/openrouter-pricing")>();
  return {
    ...original,
    computeOpenRouterCost: (...a: unknown[]) => mockComputeOpenRouterCost(...a),
  };
});

const mockAcquireRecheckLock = vi.hoisted(() => vi.fn());
const mockReleaseRecheckLock = vi.hoisted(() => vi.fn());
const mockStartRecheckLockRenewal = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/recheck-lock", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/recheck-lock")>();
  return {
    ...original,
    acquireRecheckLock: (...a: unknown[]) => mockAcquireRecheckLock(...a),
    releaseRecheckLock: (...a: unknown[]) => mockReleaseRecheckLock(...a),
    startRecheckLockRenewal: (...a: unknown[]) => mockStartRecheckLockRenewal(...a),
  };
});

// The deployment's engine today. A run that names its engine never reads it.
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/backend", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/backend")>();
  return {
    ...original,
    resolveAuditBackend: (...a: unknown[]) => mockResolveAuditBackend(...a),
  };
});

vi.mock("@/lib/crypto/anthropic-key-encryption", () => ({
  decryptAnthropicKey: (payload: string) => `decrypted:${payload}`,
}));

const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockUserFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: { findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a) },
    finding: { findMany: (...a: unknown[]) => mockFindingFindMany(...a) },
    project: { findUnique: (...a: unknown[]) => mockProjectFindUnique(...a) },
    apiUsage: { aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a) },
    user: { findUnique: (...a: unknown[]) => mockUserFindUnique(...a) },
  },
}));

const mockMaterializeFsWorkingCopy = vi.hoisted(() => vi.fn());
const mockIsGitWorkingCopy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/fs-working-copy", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/repo/fs-working-copy")>();
  return {
    ...original,
    materializeFsWorkingCopy: (...a: unknown[]) => mockMaterializeFsWorkingCopy(...a),
    isGitWorkingCopy: (...a: unknown[]) => mockIsGitWorkingCopy(...a),
  };
});

import { POST } from "@/app/api/runs/[id]/rescan/route";
import { estimateRecheckCost } from "@/lib/usage/enforce";
import { DEFAULT_CLAUDE_MODEL } from "@/lib/audit/models";
import { estimateCost, P90_TOKENS } from "@/lib/usage/pricing";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";

const DAY_MS = 24 * 60 * 60 * 1_000;
const projectCreatedAt = new Date(Date.now() - 2 * DAY_MS);
const cycleEnd = new Date(projectCreatedAt.getTime() + 30 * DAY_MS).toISOString();

// One batch of ten findings at the quality model's price: 40k in, 1.5k out.
const QUALITY_BATCH_USD = 0.0475;

const project = {
  id: "project-1",
  userId: "user-1",
  useByok: false,
  repoType: "filesystem",
  repoPath: "/tmp/test-repo",
  branch: "main",
  name: "Test",
};

const managedApiRun = {
  id: "run-1",
  status: "COMPLETED",
  deletedAt: null,
  branch: "main",
  engine: "claude_api",
  engineModel: null,
  keySource: "managed",
  project,
};

function finding(i: number) {
  return {
    id: `f${i}`,
    title: `Finding ${i}`,
    description: "desc",
    filePath: `src/file-${i}.ts`,
    lineNumber: i,
    codeSnippet: null,
    suggestion: null,
    severity: "HIGH",
    findingRef: `H-${i}`,
    sourceMetadata: null,
    status: "RESOLVED",
  };
}

const twoFindings = [finding(1), finding(2)];

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makePost = () =>
  new NextRequest("http://localhost/api/runs/run-1/rescan", { method: "POST" });

function capRefusalBody(projectedCost: number) {
  return {
    error: "Project cap exceeded",
    code: "CAP_EXCEEDED",
    details: {
      currentSpend: 0.005,
      effectiveCap: 0.01,
      projectedCost,
      projected: Number((0.005 + projectedCost).toFixed(4)),
      cycleEnd,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.rescanMaxCalls = DEFAULT_RESCAN_MAX_CALLS;
  mockComputeOpenRouterCost.mockResolvedValue(new Prisma.Decimal("0.02"));
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  mockEnforceUserRateLimit.mockResolvedValue(null);
  mockAcquireRecheckLock.mockResolvedValue({ token: "lock-token", expiresAt: Date.now() + 120_000 });
  mockStartRecheckLockRenewal.mockImplementation(() => ({
    signal: new AbortController().signal,
    assertHeld: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
  }));
  mockReleaseRecheckLock.mockResolvedValue(undefined);
  mockResolveAuditBackend.mockResolvedValue({ engine: "claude_cli", backend: "claude_cli", source: "auto" });
  mockAuditRunFindFirst.mockResolvedValue(managedApiRun);
  mockFindingFindMany.mockResolvedValue(twoFindings);
  // The project's cap is $0.01 and $0.005 of it is spent this cycle.
  mockProjectFindUnique.mockResolvedValue({
    createdAt: projectCreatedAt,
    monthlyUsdCap: new Prisma.Decimal("0.01"),
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: new Prisma.Decimal("0.005") } });
  mockUserFindUnique.mockResolvedValue({
    anthropicApiKeyEncrypted: "user-key",
    anthropicApiKeyStatus: "valid",
  });
  mockMaterializeFsWorkingCopy.mockResolvedValue("/clones/fs/project-1");
  mockIsGitWorkingCopy.mockResolvedValue(false);
  mockRescanFindings.mockResolvedValue({
    results: [],
    droppedDueToBudget: 0,
    droppedDueToCallCap: 0,
    costUsd: "0",
  });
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

async function expectCapRefusal(res: Response, projectedCost: number) {
  expect(res.status).toBe(402);
  expect(await res.json()).toEqual(capRefusalBody(projectedCost));
  expect(mockProjectFindUnique).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: "project-1" } })
  );
  // Refused before any work: no lock, no copy of the code, no model call.
  expect(mockAcquireRecheckLock).not.toHaveBeenCalled();
  expect(mockMaterializeFsWorkingCopy).not.toHaveBeenCalled();
  expect(mockRescanFindings).not.toHaveBeenCalled();
}

function expectNoCapCheck() {
  expect(mockProjectFindUnique).not.toHaveBeenCalled();
  expect(mockApiUsageAggregate).not.toHaveBeenCalled();
}

describe("POST /api/runs/[id]/rescan — the 30-day cap of the instance key", () => {
  it.each(["claude_api", "claude_sdk"])(
    "refuses a %s run on the instance key over the cap with 402 CAP_EXCEEDED and no model call",
    async (engine) => {
      mockAuditRunFindFirst.mockResolvedValue({ ...managedApiRun, engine });

      const res = await POST(makePost(), makeCtx("run-1"));

      await expectCapRefusal(res, QUALITY_BATCH_USD);
    }
  );

  it("prices one batch per ten findings, at the quality model", async () => {
    mockFindingFindMany.mockResolvedValue(Array.from({ length: 11 }, (_, i) => finding(i + 1)));

    const res = await POST(makePost(), makeCtx("run-1"));

    await expectCapRefusal(res, 2 * QUALITY_BATCH_USD);
  });

  it("prices an OpenRouter re-check at the run's model, at OpenRouter prices", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...managedApiRun,
      engine: "openrouter",
      engineModel: "deepseek/deepseek-chat",
    });
    mockFindingFindMany.mockResolvedValue(Array.from({ length: 11 }, (_, i) => finding(i + 1)));

    const res = await POST(makePost(), makeCtx("run-1"));

    await expectCapRefusal(res, 0.02);
    // Two batches of the per-batch estimate, on the model the re-check calls.
    expect(mockComputeOpenRouterCost).toHaveBeenCalledExactlyOnceWith(
      "deepseek/deepseek-chat",
      2 * P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.input,
      2 * P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.output
    );
  });

  it("prices an OpenRouter re-check with no run model at the default OpenRouter model", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ ...managedApiRun, engine: "openrouter" });

    const res = await POST(makePost(), makeCtx("run-1"));

    await expectCapRefusal(res, 0.02);
    expect(mockComputeOpenRouterCost).toHaveBeenCalledExactlyOnceWith(
      defaultOpenRouterModelId(),
      P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.input,
      P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.output
    );
  });

  it("checks the cap within it and re-checks every finding", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: projectCreatedAt,
      monthlyUsdCap: new Prisma.Decimal("10"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    const verdicts = [
      { findingId: "f1", verdict: "FIXED", confidence: "high", reasoning: "gone", evidence: "" },
      { findingId: "f2", verdict: "STILL_PRESENT", confidence: "high", reasoning: "there", evidence: "" },
    ];
    mockRescanFindings.mockResolvedValue({
      results: verdicts,
      droppedDueToBudget: 0,
      droppedDueToCallCap: 0,
      costUsd: "0.01",
    });
    mockApplyVerificationResults.mockResolvedValue({
      checked: 2,
      verified: 1,
      regressed: 1,
      partial: 0,
      skipped: 0,
      failed: 0,
      summary: null,
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockApiUsageAggregate).toHaveBeenCalledTimes(1);
    expect(mockRescanFindings).toHaveBeenCalledTimes(1);
    const [sent, , opts] = mockRescanFindings.mock.calls[0];
    expect(sent.map((f: { id: string }) => f.id)).toEqual(["f1", "f2"]);
    // The cap is a pre-flight: the re-check itself still skips no finding.
    expect(opts).toMatchObject({
      engine: "claude_api",
      keyConfig: { keySource: "managed" },
      budgetUsd: 0,
    });
    // Every verdict reaches the findings and the response.
    const applied = mockApplyVerificationResults.mock.calls[0][0];
    expect(applied.findings.map((f: { id: string }) => f.id)).toEqual(["f1", "f2"]);
    expect(applied.results).toEqual(verdicts);
    const body = await res.json();
    expect(body).toMatchObject({ checked: 2, verified: 1, regressed: 1 });
    expect(body.results.map((r: { findingId: string; verdict: string }) => [r.findingId, r.verdict])).toEqual([
      ["f1", "FIXED"],
      ["f2", "STILL_PRESENT"],
    ]);
  });

  it.each(["claude_cli", "codex_cli"])(
    "does not check the cap for a %s run",
    async (engine) => {
      mockAuditRunFindFirst.mockResolvedValue({ ...managedApiRun, engine });

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      expectNoCapCheck();
      expect(mockRescanFindings).toHaveBeenCalledTimes(1);
    }
  );

  it("does not check the cap for a BYOK run, which spends the user's key", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...managedApiRun,
      keySource: "byok",
      project: { ...project, useByok: true },
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expectNoCapCheck();
    expect(mockRescanFindings.mock.calls[0][2]).toMatchObject({
      keyConfig: { keySource: "byok", apiKey: "decrypted:user-key" },
    });
  });

  it("keeps the payer of the run when the project moved to BYOK after the run", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...managedApiRun,
      keySource: "managed",
      project: { ...project, useByok: true },
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    await expectCapRefusal(res, QUALITY_BATCH_USD);
  });

  it("keeps the payer of the run when the project left BYOK after the run", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...managedApiRun,
      keySource: "byok",
      project: { ...project, useByok: false },
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expectNoCapCheck();
  });

  it("keeps the engine of the run when the deployment moved to a CLI engine after the run", async () => {
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_cli", backend: "claude_cli", source: "database" });

    const res = await POST(makePost(), makeCtx("run-1"));

    await expectCapRefusal(res, QUALITY_BATCH_USD);
    expect(mockResolveAuditBackend).not.toHaveBeenCalled();
  });

  it("keeps the engine of the run when the deployment moved to the API after the run", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ ...managedApiRun, engine: "claude_cli" });
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api", backend: "claude_api", source: "database" });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expectNoCapCheck();
    expect(mockResolveAuditBackend).not.toHaveBeenCalled();
    expect(mockRescanFindings.mock.calls[0][2]).toMatchObject({ engine: "claude_cli" });
  });

  describe("a legacy run", () => {
    it("with no key source pays from the project's key: the instance key is capped", async () => {
      mockAuditRunFindFirst.mockResolvedValue({
        ...managedApiRun,
        keySource: null,
        project: { ...project, useByok: false },
      });

      const res = await POST(makePost(), makeCtx("run-1"));

      await expectCapRefusal(res, QUALITY_BATCH_USD);
    });

    it("with no key source pays from the project's key: a BYOK key is not capped", async () => {
      mockAuditRunFindFirst.mockResolvedValue({
        ...managedApiRun,
        keySource: null,
        project: { ...project, useByok: true },
      });

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      expectNoCapCheck();
      expect(mockRescanFindings.mock.calls[0][2]).toMatchObject({
        keyConfig: { keySource: "byok", apiKey: "decrypted:user-key" },
      });
    });

    it("with no engine runs on the deployment's engine: the API engine is capped", async () => {
      mockAuditRunFindFirst.mockResolvedValue({ ...managedApiRun, engine: null, keySource: null });
      mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api", backend: "claude_api", source: "database" });

      const res = await POST(makePost(), makeCtx("run-1"));

      await expectCapRefusal(res, QUALITY_BATCH_USD);
      expect(mockResolveAuditBackend).toHaveBeenCalledTimes(1);
    });

    it("with no engine runs on the deployment's engine: a CLI engine is not capped", async () => {
      mockAuditRunFindFirst.mockResolvedValue({ ...managedApiRun, engine: null, keySource: null });
      mockResolveAuditBackend.mockResolvedValue({ engine: "claude_cli", backend: "claude_cli", source: "auto" });

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      expectNoCapCheck();
      // The re-check runs on the engine the cap decision read.
      expect(mockRescanFindings.mock.calls[0][2]).toMatchObject({ engine: "claude_cli" });
    });

    it("with no engine and a BYOK key source re-checks on the user's key: not capped", async () => {
      mockAuditRunFindFirst.mockResolvedValue({
        ...managedApiRun,
        engine: null,
        keySource: "byok",
        project: { ...project, useByok: true },
      });
      mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api", backend: "claude_api", source: "database" });

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      expectNoCapCheck();
      // A BYOK re-check needs no instance key.
      expect(mockResolveAuditBackend).toHaveBeenCalledExactlyOnceWith(undefined, {
        allowMissingApiKey: true,
      });
      expect(mockRescanFindings.mock.calls[0][2]).toMatchObject({
        engine: "claude_api",
        keyConfig: { keySource: "byok", apiKey: "decrypted:user-key" },
      });
    });

    it("with no engine and a BYOK key source refuses a key marked invalid before any work", async () => {
      mockAuditRunFindFirst.mockResolvedValue({
        ...managedApiRun,
        engine: null,
        keySource: "byok",
        project: { ...project, useByok: true },
      });
      mockResolveAuditBackend.mockResolvedValue({ engine: "claude_api", backend: "claude_api", source: "database" });
      mockUserFindUnique.mockResolvedValue({
        anthropicApiKeyEncrypted: "user-key",
        anthropicApiKeyStatus: "invalid",
      });

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(403);
      expect(mockRescanFindings).not.toHaveBeenCalled();
    });
  });
});

describe("POST /api/runs/[id]/rescan — the rescan call cap", () => {
  const cliRun = { ...managedApiRun, engine: "claude_cli" };
  const findings = (n: number) => Array.from({ length: n }, (_, i) => finding(i + 1));

  it("refuses a re-check that needs more calls than the cap, before any work", async () => {
    mockEnv.rescanMaxCalls = 1;
    mockAuditRunFindFirst.mockResolvedValue(cliRun);
    mockFindingFindMany.mockResolvedValue(findings(11));

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.errors).toEqual({ code: "recheck_call_cap" });
    expect(body.error).toContain("11 findings");
    expect(body.error).toContain("10 findings");
    // Refused before any work: no lock, no copy of the code, no model call, no verdict.
    expect(mockAcquireRecheckLock).not.toHaveBeenCalled();
    expect(mockMaterializeFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockApplyVerificationResults).not.toHaveBeenCalled();
  });

  it("re-checks a request that fits the cap exactly", async () => {
    mockEnv.rescanMaxCalls = 1;
    mockAuditRunFindFirst.mockResolvedValue(cliRun);
    mockFindingFindMany.mockResolvedValue(findings(10));

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockRescanFindings.mock.calls[0][0]).toHaveLength(10);
  });

  it("gives no verdict to a finding the rescan did not send when it still stops at the cap", async () => {
    mockAuditRunFindFirst.mockResolvedValue(cliRun);
    mockRescanFindings.mockResolvedValue({
      results: [
        { findingId: "f1", verdict: "FIXED", confidence: "high", reasoning: "gone", evidence: "" },
      ],
      droppedDueToBudget: 0,
      droppedDueToCallCap: 1,
      costUsd: "0",
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    // f2 was never sent: it keeps its status, it does not read as a regression.
    const applied = mockApplyVerificationResults.mock.calls[0][0];
    expect(applied.findings.map((f: { id: string }) => f.id)).toEqual(["f1"]);
  });
});

describe("estimateRecheckCost", () => {
  const batchAt = (model: string) =>
    estimateCost(
      model,
      P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.input,
      P90_TOKENS.RECONCILE_RESCAN_PER_BATCH.output
    );

  it.each([
    [1, 1],
    [10, 1],
    [11, 2],
    [100, 10],
  ])("prices %i findings as %i batches", (findingCount, batches) => {
    expect(estimateRecheckCost({ findingCount, model: QUALITY_MODEL }).toString()).toBe(
      batchAt(QUALITY_MODEL).times(batches).toString()
    );
  });

  it("prices the default model when none is named", () => {
    expect(estimateRecheckCost({ findingCount: 5 }).toString()).toBe(
      batchAt(DEFAULT_CLAUDE_MODEL).toString()
    );
  });
});

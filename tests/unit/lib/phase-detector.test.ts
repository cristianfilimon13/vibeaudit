import { beforeEach, describe, expect, it, vi } from "vitest";

const mockProjectPromptConfigFindMany = vi.hoisted(() => vi.fn());
const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockSendPrompt = vi.hoisted(() => vi.fn());
const mockSendPromptViaCli = vi.hoisted(() => vi.fn());
const mockRecordUsage = vi.hoisted(() => vi.fn());
const mockSendOpenRouterCompletion = vi.hoisted(() => vi.fn());
const mockComputeOpenRouterCost = vi.hoisted(() => vi.fn());
// The fallback flag the price after a call returns; a case sets it.
const priceFallback = vi.hoisted(() => ({ on: false }));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    projectPromptConfig: {
      findMany: (...args: unknown[]) => mockProjectPromptConfigFindMany(...args),
    },
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      findUnique: (...args: unknown[]) => mockProjectFindUnique(...args),
      update: (...args: unknown[]) => mockProjectUpdate(...args),
    },
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
  },
}));

vi.mock("@/lib/crypto/anthropic-key-encryption", () => ({
  decryptAnthropicKey: vi.fn(() => "sk-ant-user"),
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));

// detectAuditPhases schedules only the active domain set
// (getActiveDomains()), not Object.values(AuditDomain). Mocked directly
// instead of going through a real AuditPrompt table.
const mockGetActiveDomains = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: (...args: unknown[]) => mockGetActiveDomains(...args),
}));

vi.mock("@/lib/audit/claude-client", () => ({
  sendPrompt: (...args: unknown[]) => mockSendPrompt(...args),
}));

vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: (...args: unknown[]) => mockSendPromptViaCli(...args),
}));

vi.mock("@/lib/audit/codex-cli-client", () => ({
  sendPromptViaCodexCli: vi.fn(),
}));

vi.mock("@/lib/usage/record", () => ({
  recordUsage: (...args: unknown[]) => mockRecordUsage(...args),
}));

vi.mock("@/lib/audit/openrouter-client", () => ({
  sendOpenRouterCompletion: (...args: unknown[]) => mockSendOpenRouterCompletion(...args),
}));

// OpenRouter prices come from its models endpoint behind Redis; the suite
// fixes them instead.
vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost: (...args: unknown[]) => mockComputeOpenRouterCost(...args),
  // The price after a paid call, delegated to the compute stub.
  priceOpenRouterCall: async (model: string, input: number, output: number) => ({
    costUsd: Number(String(await mockComputeOpenRouterCost(model, input, output))),
    pricingFallback: priceFallback.on,
  }),
}));

import { detectAuditPhases } from "@/lib/audit/phase-detector";
import { Prisma } from "@/generated/prisma";

describe("detectAuditPhases", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    priceFallback.on = false;
    mockProjectPromptConfigFindMany.mockResolvedValue([]);
    mockProjectFindFirst.mockResolvedValue({ config: {} });
    mockProjectUpdate.mockResolvedValue({});
    mockGetActiveDomains.mockResolvedValue(["ARCHITECTURE", "SECURITY", "CODE_QUALITY"]);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "environment",
    });
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify([["ARCHITECTURE"], ["SECURITY", "CODE_QUALITY"]]),
      inputTokens: 120,
      outputTokens: 30,
      model: "claude-sonnet-4-6",
      durationMs: 1000,
    });
  });

  it("records PHASE_DETECT usage on API path when usage context is present", async () => {
    const result = await detectAuditPhases("project-1", "/repo", {
      userId: "user-1",
      auditRunId: "run-1",
    });

    expect(result.phases[0]).toEqual(["ARCHITECTURE"]);
    expect(mockRecordUsage).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user-1",
      projectId: "project-1",
      auditRunId: "run-1",
      kind: "PHASE_DETECT",
      model: "claude-sonnet-4-6",
      costUsdOverride: undefined,
    }));
  });

  it("skips recording when usage context is absent", async () => {
    await detectAuditPhases("project-1", "/repo");
    expect(mockRecordUsage).not.toHaveBeenCalled();
  });

  it("writes no ledger row for a CLI detection: the platform pays nothing", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "environment",
    });
    mockSendPromptViaCli.mockResolvedValue({
      content: JSON.stringify([["ARCHITECTURE"]]),
      inputTokens: 80,
      outputTokens: 10,
      model: "cli",
      durationMs: 1000,
    });

    await detectAuditPhases("project-1", "/repo", { userId: "user-1" });

    expect(mockSendPromptViaCli).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      "/repo",
      expect.objectContaining({ timeoutMs: 120_000, maxTurns: 1 })
    );
    expect(mockRecordUsage).not.toHaveBeenCalled();
  });

  it("records usage before parsing so malformed responses still count", async () => {
    mockSendPrompt.mockResolvedValue({
      content: "not-json",
      inputTokens: 100,
      outputTokens: 20,
      model: "claude-sonnet-4-6",
      durationMs: 1000,
    });

    await expect(
      detectAuditPhases("project-1", "/repo", { userId: "user-1" })
    ).rejects.toThrow("Failed to parse phase detection response");

    expect(mockRecordUsage).toHaveBeenCalledTimes(1);
  });

  describe("on the run's engine", () => {
    const openRouterUsage = {
      userId: "user-1",
      auditRunId: "run-1",
      engine: "openrouter" as const,
      engineModel: "x-ai/grok-4.6",
      keySource: "managed" as const,
    };

    beforeEach(() => {
      mockSendOpenRouterCompletion.mockResolvedValue({
        content: JSON.stringify([["ARCHITECTURE"], ["SECURITY", "CODE_QUALITY"]]),
        tokensUsed: 150,
        inputTokens: 120,
        outputTokens: 30,
        model: "x-ai/grok-4.6",
        durationMs: 1000,
        costUsd: 0.0002,
      });
      mockComputeOpenRouterCost.mockResolvedValue(new Prisma.Decimal("0.0123"));
    });

    it("regression: usage.engine openrouter detects on OpenRouter, not on the Anthropic key", async () => {
      const result = await detectAuditPhases("project-1", "/repo", openRouterUsage);

      expect(result.phases[0]).toEqual(["ARCHITECTURE"]);
      expect(mockSendPrompt).not.toHaveBeenCalled();
      expect(mockSendOpenRouterCompletion).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ model: "x-ai/grok-4.6", timeoutMs: 120_000 })
      );
      // The run's engine is used as is: the instance default is not read.
      expect(mockResolveAuditBackend).not.toHaveBeenCalled();
    });

    it("records the OpenRouter cost of the detection on the ledger", async () => {
      await detectAuditPhases("project-1", "/repo", openRouterUsage);

      expect(mockComputeOpenRouterCost).toHaveBeenCalledWith("x-ai/grok-4.6", 120, 30);
      expect(mockRecordUsage).toHaveBeenCalledWith(expect.objectContaining({
        userId: "user-1",
        projectId: "project-1",
        auditRunId: "run-1",
        kind: "PHASE_DETECT",
        model: "x-ai/grok-4.6",
        costUsdOverride: 0.0123,
      }));
    });

    it("flags a detection priced at the conservative fallback on its ledger row", async () => {
      priceFallback.on = true;

      await detectAuditPhases("project-1", "/repo", openRouterUsage);

      expect(mockRecordUsage).toHaveBeenCalledWith(expect.objectContaining({
        kind: "PHASE_DETECT",
        metadata: { pricingFallback: true },
      }));
    });

    it("hands the caller's signal to the client", async () => {
      const controller = new AbortController();

      await detectAuditPhases("project-1", "/repo", {
        ...openRouterUsage,
        signal: controller.signal,
      });

      expect(mockSendOpenRouterCompletion.mock.calls[0][2].signal).toBe(controller.signal);
    });

    it("a BYOK run on claude_api detects on the user's key and writes no ledger row", async () => {
      mockProjectFindUnique.mockResolvedValue({ id: "project-1", userId: "user-1", useByok: true });
      mockUserFindUnique.mockResolvedValue({
        anthropicApiKeyEncrypted: "enc",
        anthropicApiKeyStatus: "valid",
      });

      await detectAuditPhases("project-1", "/repo", {
        userId: "user-1",
        auditRunId: "run-1",
        engine: "claude_api",
        engineModel: null,
        keySource: "byok",
      });

      expect(mockSendPrompt).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ apiKey: "sk-ant-user", keySource: "byok" })
      );
      expect(mockRecordUsage).not.toHaveBeenCalled();
    });

    it("a BYOK detection on a deleted project never reads the user's key", async () => {
      // The row exists but is soft-deleted: a read that filters deletedAt finds nothing.
      const deletedRow = { id: "project-1", userId: "user-1", useByok: true, config: {} };
      const readsLive = (args: unknown) =>
        (args as { where?: { deletedAt?: unknown } }).where?.deletedAt === null;
      mockProjectFindUnique.mockImplementation(async (args: unknown) =>
        readsLive(args) ? null : deletedRow
      );
      mockProjectFindFirst.mockImplementation(async (args: unknown) =>
        readsLive(args) ? null : deletedRow
      );
      mockUserFindUnique.mockResolvedValue({
        anthropicApiKeyEncrypted: "enc",
        anthropicApiKeyStatus: "valid",
      });

      await expect(
        detectAuditPhases("project-1", "/repo", {
          userId: "user-1",
          auditRunId: "run-1",
          engine: "claude_api",
          keySource: "byok",
        })
      ).rejects.toThrow(/not found/);
      expect(mockUserFindUnique).not.toHaveBeenCalled();
      expect(mockSendPrompt).not.toHaveBeenCalled();
    });

    // The ledger follows the key the call spent. A non-Anthropic engine spends
    // the platform's key whatever key source the caller passed.
    it("an OpenRouter detection goes on the ledger even when the caller says byok", async () => {
      await detectAuditPhases("project-1", "/repo", { ...openRouterUsage, keySource: "byok" });

      expect(mockRecordUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "PHASE_DETECT",
          model: "x-ai/grok-4.6",
          costUsdOverride: 0.0123,
        })
      );
    });

    it("a managed run on claude_api never reads the user's key", async () => {
      await detectAuditPhases("project-1", "/repo", {
        userId: "user-1",
        auditRunId: "run-1",
        engine: "claude_api",
        keySource: "managed",
      });

      expect(mockProjectFindUnique).not.toHaveBeenCalled();
      expect(mockUserFindUnique).not.toHaveBeenCalled();
      expect(mockSendPrompt.mock.calls[0][2]).not.toHaveProperty("apiKey");
      expect(mockRecordUsage).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "PHASE_DETECT", costUsdOverride: undefined })
      );
    });

    it("without usage.engine, the engine resolves as before", async () => {
      await detectAuditPhases("project-1", "/repo", { userId: "user-1" });

      expect(mockResolveAuditBackend).toHaveBeenCalledTimes(1);
      expect(mockSendPrompt).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ timeoutMs: 120_000 })
      );
      expect(mockSendOpenRouterCompletion).not.toHaveBeenCalled();
    });
  });
});

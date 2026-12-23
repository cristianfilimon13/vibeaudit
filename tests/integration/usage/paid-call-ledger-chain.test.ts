import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A paid call is priced, written to the ledger, parked on the DLQ when the DB
// is down, and drained back later. Each step is tested alone elsewhere, with
// the next step mocked. Here the price, the lost-work row, the ledger and the
// DLQ are the real modules; only Prisma, Redis, the network and the LLM call
// are fakes.

const warn = vi.hoisted(() => vi.fn());
const error = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error,
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

const mockCreate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    apiUsage: {
      create: (...args: unknown[]) => mockCreate(...args),
    },
  },
}));

// An in-memory Redis with the commands the price cache and the DLQ use. A
// command named in `hang` never settles and changes nothing, as a command does
// while the shared client waits for a lost server.
const redis = vi.hoisted(() => {
  const lists = new Map<string, string[]>();
  const strings = new Map<string, string>();
  const hang = new Set<string>();
  const never = <T>(): Promise<T> => new Promise<T>(() => {});
  const list = (key: string): string[] => {
    let values = lists.get(key);
    if (!values) {
      values = [];
      lists.set(key, values);
    }
    return values;
  };
  return {
    lists,
    hang,
    list,
    reset(): void {
      lists.clear();
      strings.clear();
      hang.clear();
    },
    get: async (key: string): Promise<string | null> => {
      if (hang.has("get")) return never();
      return strings.get(key) ?? null;
    },
    set: async (key: string, value: string): Promise<"OK"> => {
      if (hang.has("set")) return never();
      strings.set(key, value);
      return "OK";
    },
    rpush: async (key: string, ...values: string[]): Promise<number> => {
      if (hang.has("rpush")) return never();
      list(key).push(...values);
      return list(key).length;
    },
    llen: async (key: string): Promise<number> => list(key).length,
    lmove: async (
      source: string,
      destination: string,
      from: "LEFT" | "RIGHT",
      to: "LEFT" | "RIGHT"
    ): Promise<string | null> => {
      const values = list(source);
      const value = from === "LEFT" ? values.shift() : values.pop();
      if (value === undefined) return null;
      if (to === "LEFT") list(destination).unshift(value);
      else list(destination).push(value);
      return value;
    },
    lrem: async (key: string, count: number, value: string): Promise<number> => {
      if (count !== 1) throw new Error(`fake lrem supports count 1, got ${count}`);
      const values = list(key);
      const index = values.indexOf(value);
      if (index === -1) return 0;
      values.splice(index, 1);
      return 1;
    },
  };
});

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    get: (key: string) => redis.get(key),
    set: (key: string, value: string) => redis.set(key, value),
    rpush: (key: string, ...values: string[]) => redis.rpush(key, ...values),
    llen: (key: string) => redis.llen(key),
    lmove: (source: string, destination: string, from: "LEFT" | "RIGHT", to: "LEFT" | "RIGHT") =>
      redis.lmove(source, destination, from, to),
    lrem: (key: string, count: number, value: string) => redis.lrem(key, count, value),
  }),
}));

const mockSendQualityPrompt = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mockSendQualityPrompt(...args),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));

import { AuditDomain } from "@/generated/prisma";
import { recordLostWork, type LostWorkContext } from "@/lib/audit/lost-work";
import { OpenRouterLoopError, type OpenRouterLoopResult } from "@/lib/audit/openrouter-loop";
import { reviewFindingsBatch } from "@/lib/audit/refinement/reviewer/client";
import { SdkLoopError, type SdkLoopResult } from "@/lib/audit/sdk-loop";
import {
  USAGE_DLQ_KEY,
  USAGE_DLQ_PROCESSING_KEY,
  USAGE_DLQ_PUSH_TIMEOUT_MS,
  drainUsageDlq,
  type UsageDlqRecord,
} from "@/lib/usage/dlq";
import { FALLBACK_MODEL, estimateCost } from "@/lib/usage/pricing";
import { REDIS_TIMEOUT_MS } from "@/lib/with-timeout";
import { buildFinding } from "../../unit/lib/audit-refinement/test-helpers";

// No cache, no live-list entry and no curated price.
const UNKNOWN_MODEL = "vendor/unknown-model";
const LISTED_MODEL = "vendor/listed-model";
// The price of 1 000 input and 100 output tokens at FALLBACK_MODEL.
const CONSERVATIVE_COST = estimateCost(FALLBACK_MODEL, 1_000, 100).toString();

const fetchMock = vi.fn();

const liveList = (models: Array<{ id: string; prompt: string; completion: string }>) => ({
  ok: true,
  status: 200,
  json: async () => ({
    data: models.map(({ id, prompt, completion }) => ({ id, pricing: { prompt, completion } })),
  }),
});

const openRouterPartial = (overrides: Partial<OpenRouterLoopResult> = {}): OpenRouterLoopResult => ({
  content: "",
  tokensUsed: 1_100,
  inputTokens: 1_000,
  outputTokens: 100,
  model: UNKNOWN_MODEL,
  durationMs: 100,
  turnCount: 1,
  toolCalls: [],
  exhaustedMaxTurns: false,
  ...overrides,
});

const sdkPartial = (overrides: Partial<SdkLoopResult> = {}): SdkLoopResult => ({
  content: "",
  tokensUsed: 1_100,
  inputTokens: 1_000,
  outputTokens: 100,
  cacheReadInputTokens: 30,
  cacheCreationInputTokens: 40,
  model: "claude-unreleased-9",
  durationMs: 100,
  turnCount: 1,
  toolCalls: [],
  exhaustedMaxTurns: false,
  ...overrides,
});

const context = (overrides: Partial<LostWorkContext> = {}): LostWorkContext => ({
  userId: "user-1",
  projectId: "project-1",
  auditRunId: "run-1",
  auditResultId: null,
  domain: AuditDomain.SECURITY,
  engine: "openrouter",
  model: null,
  keySource: "managed",
  retryAttempt: 2,
  ...overrides,
});

const timedOut = (partial: OpenRouterLoopResult) =>
  new OpenRouterLoopError("OpenRouter global timeout after 600000ms", partial);

interface CreateData {
  id: string;
  createdAt: Date;
  model: string;
  kind: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: { toString(): string };
  metadata?: Record<string, unknown>;
}

const createCall = (index: number): CreateData =>
  (mockCreate.mock.calls[index]?.[0] as { data: CreateData }).data;

const parked = (key: string): UsageDlqRecord[] =>
  redis.list(key).map((raw) => JSON.parse(raw) as UsageDlqRecord);

beforeEach(() => {
  vi.clearAllMocks();
  redis.reset();
  mockCreate.mockResolvedValue({});
  fetchMock.mockRejectedValue(new Error("network down"));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a failed OpenRouter attempt, from its price to the ledger", () => {
  it("a model on the live list leaves one lost-work row at the live price", async () => {
    fetchMock.mockResolvedValue(
      liveList([{ id: LISTED_MODEL, prompt: "0.000001", completion: "0.000002" }])
    );

    await recordLostWork(timedOut(openRouterPartial({ model: LISTED_MODEL })), context());

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const row = createCall(0);
    expect(row).toMatchObject({ model: LISTED_MODEL, kind: "AUDIT", inputTokens: 1_000, outputTokens: 100 });
    expect(row.costUsd.toString()).toBe("0.0012");
    expect(row.metadata).toEqual({
      lostWork: true,
      trigger: "runner_retry",
      retryAttempt: 2,
      reason: "timeout",
      domain: AuditDomain.SECURITY,
    });
    expect(row.id).toMatch(/^c[0-9a-z]{24}$/);
    expect(row.createdAt).toBeInstanceOf(Date);
  });

  it("a model priced nowhere leaves one row at the conservative price, flagged by the price and not priced again", async () => {
    await recordLostWork(timedOut(openRouterPartial()), context());

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const row = createCall(0);
    expect(row.costUsd.toString()).toBe(CONSERVATIVE_COST);
    expect(row.metadata).toEqual({
      lostWork: true,
      trigger: "runner_retry",
      retryAttempt: 2,
      reason: "timeout",
      domain: AuditDomain.SECURITY,
      pricingFallback: true,
    });
    expect(warn).toHaveBeenCalledWith(
      "OpenRouter call priced at the conservative fallback",
      expect.objectContaining({ model: UNKNOWN_MODEL, fallbackModel: FALLBACK_MODEL })
    );
    // The ledger takes the price it is given: it does not price the row again.
    expect(warn).not.toHaveBeenCalledWith("usage_pricing_fallback", expect.anything());
  });

  it("with the database down, the flagged row is parked and the next drain writes the same row", async () => {
    mockCreate.mockRejectedValueOnce(new Error("database down"));

    await recordLostWork(timedOut(openRouterPartial()), context());

    const first = createCall(0);
    const [record] = parked(USAGE_DLQ_KEY);
    expect(parked(USAGE_DLQ_KEY)).toHaveLength(1);
    expect(record).toMatchObject({
      id: first.id,
      createdAt: first.createdAt.toISOString(),
      attempts: 0,
      userId: "user-1",
      projectId: "project-1",
      auditRunId: "run-1",
      model: UNKNOWN_MODEL,
      kind: "AUDIT",
      inputTokens: 1_000,
      outputTokens: 100,
      costUsd: CONSERVATIVE_COST,
    });
    expect(record?.metadata).toEqual(first.metadata);

    await expect(drainUsageDlq()).resolves.toEqual({ drained: 1, failed: 0 });

    expect(mockCreate).toHaveBeenCalledTimes(2);
    const replayed = createCall(1);
    expect(replayed.id).toBe(first.id);
    expect(replayed.createdAt.toISOString()).toBe(first.createdAt.toISOString());
    expect(replayed.costUsd.toString()).toBe(CONSERVATIVE_COST);
    expect(replayed.metadata).toEqual({
      lostWork: true,
      trigger: "runner_retry",
      retryAttempt: 2,
      reason: "timeout",
      domain: AuditDomain.SECURITY,
      pricingFallback: true,
    });
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
    expect(redis.list(USAGE_DLQ_PROCESSING_KEY)).toEqual([]);
  });

  it("with Redis and the database down, the call returns after the two deadlines and logs the full row", async () => {
    vi.useFakeTimers();
    redis.hang.add("get");
    redis.hang.add("rpush");
    mockCreate.mockRejectedValue(new Error("database down"));

    let settled = false;
    const done = recordLostWork(timedOut(openRouterPartial()), context()).then(() => {
      settled = true;
    });

    // The price waits for the cache deadline, then falls to the conservative price.
    await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS - 1);
    expect(mockCreate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mockCreate).toHaveBeenCalledTimes(1);

    // The parked copy waits for the push deadline, then goes to the error log.
    await vi.advanceTimersByTimeAsync(USAGE_DLQ_PUSH_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);

    const row = createCall(0);
    expect(error).toHaveBeenCalledWith(
      "usage_dlq_push_failed",
      expect.objectContaining({
        id: row.id,
        userId: "user-1",
        projectId: "project-1",
        auditRunId: "run-1",
        kind: "AUDIT",
        model: UNKNOWN_MODEL,
        input: 1_000,
        output: 100,
        cost: CONSERVATIVE_COST,
        createdAt: row.createdAt.toISOString(),
        attempts: 0,
        metadata: expect.objectContaining({ lostWork: true, pricingFallback: true }),
      })
    );
    expect(redis.list(USAGE_DLQ_KEY)).toEqual([]);
  });
});

describe("a failed Anthropic attempt on a model the price table does not know", () => {
  it("gets the conservative price from the ledger and keeps its lost-work fields", async () => {
    await recordLostWork(
      new SdkLoopError("SDK loop failed: 529 overloaded", sdkPartial()),
      context({ engine: "claude_sdk" })
    );

    // An Anthropic attempt is priced by the ledger, never by OpenRouter.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const row = createCall(0);
    expect(row.costUsd.toString()).toBe(
      estimateCost(FALLBACK_MODEL, 1_000, 100, 30, 40).toString()
    );
    expect(row.metadata).toEqual({
      lostWork: true,
      trigger: "runner_retry",
      retryAttempt: 2,
      reason: "other",
      domain: AuditDomain.SECURITY,
      pricingFallback: true,
    });
    expect(warn).toHaveBeenCalledWith(
      "usage_pricing_fallback",
      expect.objectContaining({ model: "claude-unreleased-9", kind: "AUDIT" })
    );
  });
});

describe("a reviewer batch on OpenRouter", () => {
  it("parks its flagged row with the batch fields when the database is down, and keeps its verdicts", async () => {
    mockCreate.mockRejectedValueOnce(new Error("database down"));
    mockSendQualityPrompt.mockResolvedValue({
      response: {
        content: JSON.stringify({
          results: [
            {
              findingId: "finding-1",
              verdict: "VERIFIED",
              reason: "Supported",
              citation: "const leaked = true;",
              reviewedSeverity: "HIGH",
            },
          ],
        }),
        tokensUsed: 1_100,
        inputTokens: 1_000,
        outputTokens: 100,
        model: UNKNOWN_MODEL,
        durationMs: 10,
      },
      viaCli: false,
    });

    const response = await reviewFindingsBatch(
      [{ findingId: "finding-1", finding: buildFinding(), snippet: "const leaked = true;" }],
      { userId: "user-1", projectId: "project-1", auditRunId: "run-1" },
      undefined,
      "openrouter",
      { keySource: "managed" },
      UNKNOWN_MODEL
    );

    expect(response.ok).toBe(true);
    expect(response.results).toEqual([
      expect.objectContaining({ findingId: "finding-1", verdict: "VERIFIED" }),
    ]);

    const [record] = parked(USAGE_DLQ_KEY);
    expect(parked(USAGE_DLQ_KEY)).toHaveLength(1);
    expect(record).toMatchObject({
      id: createCall(0).id,
      attempts: 0,
      kind: "REFINEMENT_REVIEWER",
      model: UNKNOWN_MODEL,
      costUsd: CONSERVATIVE_COST,
      metadata: { findingCount: 1, pricingFallback: true },
    });

    await expect(drainUsageDlq()).resolves.toEqual({ drained: 1, failed: 0 });
    expect(createCall(1)).toMatchObject({
      id: createCall(0).id,
      kind: "REFINEMENT_REVIEWER",
      metadata: { findingCount: 1, pricingFallback: true },
    });
  });
});

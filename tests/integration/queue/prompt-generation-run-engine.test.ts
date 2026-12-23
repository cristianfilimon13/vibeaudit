import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The prompt-generation worker and the prompt generator together: the worker
 * reads the run's engine, model, key source and cancel signal, and the real
 * generator and engine dispatch act on them. Each side has its own suite, and
 * each one mocks the other; this file runs them as one path. Only the
 * transports (the engine clients), the queue and the database are mocked.
 */

vi.mock("@/lib/logger", () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn().mockReturnValue({}),
}));

type Processor = (job: {
  data: { projectId: string; engine?: string | null; auditRunId?: string };
  updateProgress: (progress: unknown) => Promise<void>;
}) => Promise<void>;

const workerState = vi.hoisted(() => ({
  processor: null as Processor | null,
}));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    _name: string,
    processor: Processor
  ) {
    workerState.processor = processor;
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
}));

// One row per table, shared by the worker and the generator.
const db = vi.hoisted(() => ({
  run: null as null | {
    status: string;
    branch: string | null;
    engine: string | null;
    engineModel: string | null;
    keySource: string | null;
  },
  projectFindFirst: vi.fn(),
  projectFindUnique: vi.fn(),
  projectUpdateMany: vi.fn(),
  auditRunUpdateMany: vi.fn(),
  auditPromptFindMany: vi.fn(),
  auditPromptFindFirst: vi.fn(),
  promptConfigUpsert: vi.fn(),
  userFindUnique: vi.fn(),
  apiUsageAggregate: vi.fn(),
  apiUsageCreate: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction(write: (tx: unknown) => Promise<unknown>) {
      return write(this);
    },
    project: {
      findFirst: (...a: unknown[]) => db.projectFindFirst(...a),
      findUnique: (...a: unknown[]) => db.projectFindUnique(...a),
      updateMany: (...a: unknown[]) => db.projectUpdateMany(...a),
    },
    auditRun: {
      findUnique: async () => (db.run ? { ...db.run } : null),
      updateMany: (...a: unknown[]) => db.auditRunUpdateMany(...a),
    },
    auditPrompt: {
      findMany: (...a: unknown[]) => db.auditPromptFindMany(...a),
      findFirst: (...a: unknown[]) => db.auditPromptFindFirst(...a),
    },
    projectPromptConfig: {
      upsert: (...a: unknown[]) => db.promptConfigUpsert(...a),
    },
    user: {
      findUnique: (...a: unknown[]) => db.userFindUnique(...a),
    },
    apiUsage: {
      aggregate: (...a: unknown[]) => db.apiUsageAggregate(...a),
      create: (...a: unknown[]) => db.apiUsageCreate(...a),
    },
  },
}));

const auditQueueAdd = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: auditQueueAdd }),
}));

const sendAutoStartFailedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-auto-start-failed-email", () => ({
  sendAutoStartFailedEmail: (...a: unknown[]) => sendAutoStartFailedEmail(...a),
}));

vi.mock("@/lib/github/fetch-project", () => ({
  ensureCloneOnBranch: vi.fn().mockResolvedValue(undefined),
}));

// The test owns the cancel: it aborts this controller where the real watcher
// would see the run turn CANCELED on its next poll.
const cancellation = vi.hoisted(() => ({
  controller: new AbortController(),
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: async () => ({
    signal: cancellation.controller.signal,
    stop: vi.fn(),
  }),
}));

// The engine transports: no live call leaves the test.
vi.mock("@/lib/audit/claude-client", () => ({ sendPrompt: vi.fn() }));
vi.mock("@/lib/audit/claude-cli-client", () => ({ sendPromptViaCli: vi.fn() }));
vi.mock("@/lib/audit/codex-cli-client", () => ({ sendPromptViaCodexCli: vi.fn() }));
vi.mock("@/lib/audit/openrouter-client", () => ({ sendOpenRouterCompletion: vi.fn() }));
vi.mock("@/lib/audit/openrouter-pricing", () => {
  const computeOpenRouterCost = vi.fn();
  return {
    computeOpenRouterCost,
    // The price after a paid call, delegated to the compute stub.
    priceOpenRouterCall: async (model: string, input: number, output: number) => ({
      costUsd: Number(String(await computeOpenRouterCost(model, input, output))),
      pricingFallback: false,
    }),
  };
});
vi.mock("@/lib/crypto/anthropic-key-encryption", () => ({
  decryptAnthropicKey: vi.fn(() => "sk-ant-user"),
}));
vi.mock("@/lib/audit/context-builder", () => ({
  buildContext: vi.fn().mockResolvedValue("## file.ts\n\nconst x = 1;"),
  createContextSession: vi.fn(() => ({ filesByRepo: new Map(), checkoutPromises: new Map() })),
}));

// The instance has an Anthropic key and an OpenRouter key: the engine the run
// names decides which one pays.
process.env.ANTHROPIC_API_KEY = "test-key";
process.env.AUDIT_USE_CLI = "false";
process.env.OPENROUTER_API_KEY = "test-openrouter-key";

import {
  startPromptGenerationWorker,
  stopPromptGenerationWorker,
} from "@/lib/queue/prompt-generation-worker";
import { sendPrompt } from "@/lib/audit/claude-client";
import { sendPromptViaCli } from "@/lib/audit/claude-cli-client";
import { sendOpenRouterCompletion } from "@/lib/audit/openrouter-client";
import { computeOpenRouterCost } from "@/lib/audit/openrouter-pricing";
import { Prisma } from "@/generated/prisma";

const mockSendPrompt = vi.mocked(sendPrompt);
const mockSendPromptViaCli = vi.mocked(sendPromptViaCli);
const mockSendOpenRouterCompletion = vi.mocked(sendOpenRouterCompletion);
const mockComputeOpenRouterCost = vi.mocked(computeOpenRouterCost);

const PROMPTS = [
  { id: "prompt-1", domain: "SECURITY", version: 1, name: "Security", content: "Security meta-template", active: true, promptConfigs: [] },
  { id: "prompt-2", domain: "ARCHITECTURE", version: 1, name: "Architecture", content: "Architecture meta-template", active: true, promptConfigs: [] },
];

const GENERATED = {
  content: "# Generated prompt",
  tokensUsed: 1500,
  durationMs: 800,
  inputTokens: 1400,
  outputTokens: 100,
  model: "claude-sonnet-4-20250514",
};

// The job names claude_api; the run it belongs to decides the engine.
const runJob = () => ({
  data: { projectId: "proj-1", engine: "claude_api", auditRunId: "run-1" },
  updateProgress: vi.fn().mockResolvedValue(undefined),
});

function runWrites(): Array<Record<string, unknown>> {
  return db.auditRunUpdateMany.mock.calls.map(
    (call) => (call[0] as { data: Record<string, unknown> }).data
  );
}

function projectWrites(): Array<Record<string, unknown>> {
  return db.projectUpdateMany.mock.calls.map(
    (call) => (call[0] as { data: Record<string, unknown> }).data
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  workerState.processor = null;
  cancellation.controller = new AbortController();
  db.run = {
    status: "PREPARING_PROMPTS",
    branch: "main",
    engine: "claude_api",
    engineModel: null,
    keySource: "managed",
  };
  db.projectFindFirst.mockResolvedValue({
    id: "proj-1",
    repoType: "filesystem",
    repoPath: "/repo",
    branch: "main",
    autoStartFirstAudit: true,
    userId: "user-1",
    name: "Project",
  });
  db.projectFindUnique.mockResolvedValue({
    id: "proj-1",
    userId: "user-1",
    useByok: false,
    createdAt: new Date(),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  db.projectUpdateMany.mockResolvedValue({ count: 1 });
  db.auditRunUpdateMany.mockImplementation(
    async (args: { data: { status?: string } }) => {
      if (db.run && args.data.status) db.run.status = args.data.status;
      return { count: 1 };
    }
  );
  db.auditPromptFindMany.mockResolvedValue(PROMPTS);
  db.auditPromptFindFirst.mockResolvedValue(PROMPTS[0]);
  db.promptConfigUpsert.mockResolvedValue({});
  db.userFindUnique.mockResolvedValue({
    anthropicApiKeyEncrypted: "enc",
    anthropicApiKeyStatus: "valid",
  });
  db.apiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
  db.apiUsageCreate.mockResolvedValue({ id: "usage-1" });
  auditQueueAdd.mockResolvedValue(undefined);
  sendAutoStartFailedEmail.mockResolvedValue(undefined);
  mockSendPrompt.mockResolvedValue(GENERATED);
  mockSendPromptViaCli.mockResolvedValue(GENERATED);
  mockSendOpenRouterCompletion.mockResolvedValue({
    ...GENERATED,
    model: "x-ai/grok-4.6",
    costUsd: 0.0034,
  });
  mockComputeOpenRouterCost.mockResolvedValue(new Prisma.Decimal("0.0123"));
  startPromptGenerationWorker();
});

afterEach(async () => {
  await stopPromptGenerationWorker();
});

describe("prompt generation of a run, worker and generator together", () => {
  it("an openrouter run generates on OpenRouter at the run's model and records the cost, whatever engine the job names", async () => {
    db.run = { ...db.run!, engine: "openrouter", engineModel: "x-ai/grok-4.6" };

    await workerState.processor!(runJob());

    expect(mockSendPrompt).not.toHaveBeenCalled();
    expect(mockSendOpenRouterCompletion).toHaveBeenCalledTimes(2);
    for (const call of mockSendOpenRouterCompletion.mock.calls) {
      expect(call[2]).toMatchObject({ model: "x-ai/grok-4.6" });
    }
    expect(db.apiUsageCreate).toHaveBeenCalledTimes(2);
    expect(db.apiUsageCreate.mock.calls[0][0].data).toMatchObject({
      projectId: "proj-1",
      model: "x-ai/grok-4.6",
      kind: "PROMPT_GENERATION",
    });
    expect(db.run!.status).toBe("PENDING");
    expect(auditQueueAdd).toHaveBeenCalledTimes(1);
  });

  it("the cap of a managed openrouter run refuses the generation before any OpenRouter call", async () => {
    db.run = { ...db.run!, engine: "openrouter", engineModel: "x-ai/grok-4.6" };
    db.projectFindUnique.mockResolvedValue({
      id: "proj-1",
      userId: "user-1",
      useByok: false,
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("0.001"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });
    mockComputeOpenRouterCost.mockResolvedValue(new Prisma.Decimal("0.05"));

    await expect(workerState.processor!(runJob())).rejects.toThrow("Project cap exceeded");

    expect(mockSendOpenRouterCompletion).not.toHaveBeenCalled();
    expect(mockSendPrompt).not.toHaveBeenCalled();
    // The item is priced at OpenRouter rates, on the run's model.
    expect(mockComputeOpenRouterCost).toHaveBeenCalledWith(
      "x-ai/grok-4.6",
      expect.any(Number),
      expect.any(Number)
    );
    expect(db.run!.status).toBe("FAILED");
    expect(auditQueueAdd).not.toHaveBeenCalled();
  });

  it("a cancel during the engine call stops it: the run stays CANCELED, the project rests, no failure effect", async () => {
    db.run = { ...db.run!, engine: "claude_cli" };
    let callStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      callStarted = resolve;
    });
    let callSignal: AbortSignal | undefined;
    mockSendPromptViaCli.mockImplementation(async (_system, _user, _cwd, opts) => {
      callSignal = opts?.signal;
      if (!callSignal) throw new Error("the engine call got no cancel signal");
      callStarted();
      // The CLI runs until the signal aborts it.
      return new Promise((_resolve, reject) => {
        callSignal!.addEventListener("abort", () => reject(new Error("Request was aborted.")), {
          once: true,
        });
      });
    });

    const job = workerState.processor!(runJob());
    // A job that ends before the engine call fails here, not on a timeout.
    await Promise.race([
      started,
      job.then(() => {
        throw new Error("the generation ended before the engine call");
      }),
    ]);
    // The cancel route writes CANCELED; the watcher sees it and aborts.
    db.run!.status = "CANCELED";
    cancellation.controller.abort();
    await job;

    expect(callSignal?.aborted).toBe(true);
    // The CLI engine runs one domain at a time: the cancel stops the loop.
    expect(mockSendPromptViaCli).toHaveBeenCalledTimes(1);
    expect(db.promptConfigUpsert).not.toHaveBeenCalled();
    expect(db.run!.status).toBe("CANCELED");
    expect(runWrites()).not.toContainEqual(expect.objectContaining({ status: "FAILED" }));
    expect(projectWrites().at(-1)).toEqual({
      promptGenerationStatus: "PENDING",
      promptGenerationError: null,
    });
    expect(projectWrites()).not.toContainEqual(
      expect.objectContaining({ promptGenerationStatus: "FAILED" })
    );
    expect(sendAutoStartFailedEmail).not.toHaveBeenCalled();
    expect(auditQueueAdd).not.toHaveBeenCalled();
  });
});

vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));

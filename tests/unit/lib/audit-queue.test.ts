import { beforeEach, describe, expect, it, vi } from "vitest";

const mockBaseAdd = vi.hoisted(() => vi.fn());
vi.mock("bullmq", () => {
  class Queue {
    constructor(
      public readonly name: string,
      public readonly options: Record<string, unknown>
    ) {}

    async add(name: string, data: unknown, opts?: unknown) {
      return mockBaseAdd(name, data, opts);
    }
  }

  return { Queue };
});

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({}),
}));

const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...args: unknown[]) => mockAuditRunFindUnique(...args),
    },
  },
}));

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  }),
}));

describe("audit queue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBaseAdd.mockResolvedValue({ id: "job-1" });
    mockAuditRunFindUnique.mockResolvedValue({
      project: { id: "project-1", disconnectedAt: null },
    });
  });

  it("enqueues audit runs for connected projects", async () => {
    const { getAuditQueue } = await import("@/lib/queue/audit-queue");
    const queue = getAuditQueue();

    await expect(
      queue.add("audit-run-1", { auditRunId: "run-1" })
    ).resolves.toEqual({ id: "job-1" });
    const [, data] = mockBaseAdd.mock.calls[0];
    expect(mockBaseAdd).toHaveBeenCalledWith(
      "audit-run-1",
      expect.objectContaining({ auditRunId: "run-1" }),
      undefined
    );
    expect(data.__sig).toMatch(/^[a-f0-9]{64}$/);
  });

  it("signs the job for the audit-runs queue and the job name it is added under", async () => {
    const { getAuditQueue } = await import("@/lib/queue/audit-queue");
    const { verifyJob } = await import("@/lib/queue/signing");

    await getAuditQueue().add("audit-run-1", { auditRunId: "run-1" });

    const [name, data] = mockBaseAdd.mock.calls[0];
    // The worker reads the job back from Redis, so the data goes through JSON.
    const job = {
      queueName: "audit-runs",
      name,
      data: JSON.parse(JSON.stringify(data)),
    };
    expect(verifyJob(job)).toBe(true);
    expect(verifyJob({ ...job, queueName: "prompt-generation" })).toBe(false);
    expect(verifyJob({ ...job, name: "audit-run-2" })).toBe(false);
  });

  // The workers enqueue through enqueueSigned, so the job is signed twice:
  // once by enqueueSigned and once by the guarded add, which also adds the
  // ambient requestId. The second signature must cover that field.
  it("keeps a verifiable signature when enqueueSigned adds to the audit queue", async () => {
    const { getAuditQueue } = await import("@/lib/queue/audit-queue");
    const { enqueueSigned, verifyJob } = await import("@/lib/queue/signing");
    const { runWithRequestContext } = await import("@/lib/request-context");

    await runWithRequestContext({ requestId: "req-1" }, () =>
      enqueueSigned(getAuditQueue(), "audit-run-1", { auditRunId: "run-1" })
    );

    const [name, data] = mockBaseAdd.mock.calls[0];
    expect(data.requestId).toBe("req-1");
    const job = {
      queueName: "audit-runs",
      name,
      data: JSON.parse(JSON.stringify(data)),
    };
    expect(verifyJob(job)).toBe(true);
  });

  it("refuses audit runs for disconnected projects", async () => {
    mockAuditRunFindUnique.mockResolvedValueOnce({
      project: {
        id: "project-1",
        disconnectedAt: new Date("2026-05-01T00:00:00.000Z"),
      },
    });
    const { getAuditQueue } = await import("@/lib/queue/audit-queue");
    const queue = getAuditQueue();

    await expect(
      queue.add("audit-run-1", { auditRunId: "run-1" })
    ).rejects.toThrow(/disconnected/);
    expect(mockBaseAdd).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const redisConnection = vi.hoisted(() => ({ id: "redis" }));
const queueInstances = vi.hoisted(() => [] as Array<{
  name: string;
  upsertJobScheduler: ReturnType<typeof vi.fn>;
}>);

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn(() => redisConnection),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn().mockImplementation(function (
    this: { name: string; upsertJobScheduler: ReturnType<typeof vi.fn> },
    name: string
  ) {
    this.name = name;
    this.upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
    queueInstances.push(this);
  }),
}));

describe("retention-queue", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    queueInstances.length = 0;
  });

  it("signs the sweep template for the retention queue and the sweep job name", async () => {
    const { addRetentionJob } = await import("@/lib/queue/retention-queue");
    const { verifyJob } = await import("@/lib/queue/signing");

    await addRetentionJob();

    const [schedulerId, , template] = queueInstances[0]!.upsertJobScheduler.mock.calls[0]!;
    expect(schedulerId).toBe("retention-sweep");
    // The signature binds the job name, so the test names it, not the template.
    expect(template.name).toBe("sweep");
    // The worker reads the job back from Redis, so the data goes through JSON.
    const job = {
      queueName: "retention",
      name: "sweep",
      data: JSON.parse(JSON.stringify(template.data)),
    };
    expect(verifyJob(job)).toBe(true);
    expect(verifyJob({ ...job, queueName: "watchdog" })).toBe(false);
    expect(verifyJob({ ...job, name: "scan" })).toBe(false);
  });
});

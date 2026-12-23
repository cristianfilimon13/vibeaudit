import { beforeEach, describe, expect, it, vi } from "vitest";

const redisConnection = vi.hoisted(() => ({ id: "redis" }));
const queueInstances = vi.hoisted(() => [] as Array<{
  name: string;
  options: unknown;
  upsertJobScheduler: ReturnType<typeof vi.fn>;
}>);

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn(() => redisConnection),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn().mockImplementation(function (
    this: { name: string; options: unknown; upsertJobScheduler: ReturnType<typeof vi.fn> },
    name: string,
    options: unknown
  ) {
    this.name = name;
    this.options = options;
    this.upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
    queueInstances.push(this);
  }),
}));

describe("watchdog-queue", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    queueInstances.length = 0;
  });

  it("creates a singleton watchdog queue with one-attempt job defaults", async () => {
    const { getWatchdogQueue } = await import("@/lib/queue/watchdog-queue");

    const first = getWatchdogQueue();
    const second = getWatchdogQueue();

    expect(first).toBe(second);
    expect(queueInstances).toHaveLength(1);
    expect(queueInstances[0]).toMatchObject({
      name: "watchdog",
      options: {
        connection: redisConnection,
        defaultJobOptions: {
          attempts: 1,
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 50 },
        },
      },
    });
  });

  it("upserts the fixed repeating scan scheduler", async () => {
    const { addWatchdogScanJob } = await import("@/lib/queue/watchdog-queue");
    const { WATCHDOG_SCAN_INTERVAL_MS } = await import(
      "@/lib/watchdog-constants"
    );

    await addWatchdogScanJob();

    expect(queueInstances[0]?.upsertJobScheduler).toHaveBeenCalledWith(
      "watchdog-scan",
      { every: WATCHDOG_SCAN_INTERVAL_MS },
      {
        name: "scan",
        data: expect.objectContaining({
          scan: true,
          __sig: expect.any(String),
        }),
      }
    );
  });

  it("signs the scan template for the watchdog queue and the scan job name", async () => {
    const { addWatchdogScanJob } = await import("@/lib/queue/watchdog-queue");
    const { verifyJob } = await import("@/lib/queue/signing");

    await addWatchdogScanJob();

    const [, , template] = queueInstances[0]!.upsertJobScheduler.mock.calls[0]!;
    // The worker reads the job back from Redis, so the data goes through JSON.
    const job = {
      queueName: "watchdog",
      name: template.name,
      data: JSON.parse(JSON.stringify(template.data)),
    };
    expect(verifyJob(job)).toBe(true);
    expect(verifyJob({ ...job, queueName: "retention" })).toBe(false);
    expect(verifyJob({ ...job, name: "sweep" })).toBe(false);
  });
});

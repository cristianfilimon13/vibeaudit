import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAdd = vi.hoisted(() => vi.fn());
const mockGetDeduplicationJobId = vi.hoisted(() => vi.fn());

vi.mock("bullmq", () => {
  class Queue {
    constructor(
      public readonly name: string,
      public readonly options: Record<string, unknown>
    ) {}

    add(...args: unknown[]) {
      return mockAdd(...args);
    }

    getDeduplicationJobId(...args: unknown[]) {
      return mockGetDeduplicationJobId(...args);
    }
  }

  return { Queue };
});

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({}),
}));

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  }),
}));

import {
  enqueueManualClone,
  isManualCloneHeld,
  manualCloneDedupId,
} from "@/lib/queue/repo-clone-queue";
import { verifyJob } from "@/lib/queue/signing";

describe("manual repo clone", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAdd.mockResolvedValue({ id: "job-1" });
  });

  it("keys the dedup on the project", () => {
    expect(manualCloneDedupId("p1")).toBe("manual-clone:p1");
  });

  it("enqueues a signed clone job deduplicated on the project, with no fixed jobId", async () => {
    await enqueueManualClone("p1");

    expect(mockAdd).toHaveBeenCalledTimes(1);
    const [name, data, opts] = mockAdd.mock.calls[0];
    expect(name).toBe("clone");
    expect(data).toEqual({ projectId: "p1", __sig: expect.any(String) });
    expect(verifyJob({ queueName: "repo-clone", name, data })).toBe(true);
    expect(opts).toEqual({ deduplication: { id: "manual-clone:p1" } });
    expect(opts).not.toHaveProperty("jobId");
  });

  it("reads the project dedup key: a job id means the clone is held", async () => {
    mockGetDeduplicationJobId.mockResolvedValue("job-7");

    await expect(isManualCloneHeld("p1")).resolves.toBe(true);
    expect(mockGetDeduplicationJobId).toHaveBeenCalledExactlyOnceWith("manual-clone:p1");
  });

  it("reads a free key as not held", async () => {
    mockGetDeduplicationJobId.mockResolvedValue(null);

    await expect(isManualCloneHeld("p1")).resolves.toBe(false);
  });
});

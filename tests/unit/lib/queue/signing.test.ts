// @vitest-environment node

import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nestedJson, STACK_BREAKING_DEPTH } from "@tests/helpers/deep-json";

const env = {
  QUEUE_SIGNING_SECRET: "test-queue-signing-secret-with-enough-length",
  QUEUE_SIGNING_ENFORCE: false,
};

// Same value as the module's local fallback. A test-mode signer uses it when env
// validation fails and QUEUE_SIGNING_SECRET is unset; a set value wins.
const FALLBACK_SECRET = "dev-queue-signing-secret-change-before-production";

const envFailure = vi.hoisted(() => ({ error: null as Error | null }));
const mockWarn = vi.hoisted(() => vi.fn());

vi.mock("@/lib/env", () => ({
  validateEnv: () => {
    if (envFailure.error) throw envFailure.error;
    return env;
  },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: mockWarn },
}));

// The signature format before the queue and the job name were bound: an HMAC
// over the canonical JSON of the data alone (flat data, so sorted keys suffice).
function legacySignature(data: Record<string, unknown>): string {
  const canonical = Object.keys(data)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = data[key];
      return acc;
    }, {});
  return createHmac("sha256", env.QUEUE_SIGNING_SECRET)
    .update(JSON.stringify(canonical))
    .digest("hex");
}

describe("queue signing", () => {
  beforeEach(() => {
    env.QUEUE_SIGNING_SECRET = "test-queue-signing-secret-with-enough-length";
    env.QUEUE_SIGNING_ENFORCE = false;
    envFailure.error = null;
    mockWarn.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("verifies signed job data on the queue and under the name it was signed for", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const signed = signJobData("audit-runs", "audit-run", {
      auditRunId: "run_123",
      continueRun: true,
    });

    expect(signed.__sig).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyJob({ queueName: "audit-runs", name: "audit-run", data: signed })).toBe(true);
  });

  it("rejects a payload copied to another queue", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const signed = signJobData("repo-clone", "clone", { projectId: "p1", auditRunId: "run_1" });

    expect(verifyJob({ queueName: "repo-clone", name: "clone", data: signed })).toBe(true);
    expect(
      verifyJob({ queueName: "prompt-generation", name: "clone", data: signed })
    ).toBe(false);
  });

  it("rejects a payload moved under another job name", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const signed = signJobData("repo-clone", "clone", { projectId: "p1", auditRunId: "run_1" });

    expect(
      verifyJob({ queueName: "repo-clone", name: "generate-prompts", data: signed })
    ).toBe(false);
  });

  it("rejects a valid signature followed by other characters", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const signed = signJobData("repo-clone", "clone", { projectId: "p1" });

    expect(
      verifyJob({
        queueName: "repo-clone",
        name: "clone",
        data: { ...signed, __sig: `${signed.__sig}zz` },
      })
    ).toBe(false);
  });

  it("signs a nested __sig like any other key", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const signed = signJobData("repo-clone", "clone", {
      projectId: "p1",
      nested: { __sig: "a" },
    });

    expect(verifyJob({ queueName: "repo-clone", name: "clone", data: signed })).toBe(true);
    expect(
      verifyJob({
        queueName: "repo-clone",
        name: "clone",
        data: { ...signed, nested: { __sig: "b" } },
      })
    ).toBe(false);
  });

  it("rejects a __proto__ key added to stored job data, at the top level or nested", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const signed = signJobData("audit-runs", "audit-run", {
      auditRunId: "run_123",
      nested: { a: 1 },
    });
    // BullMQ reads job data back with JSON.parse, which keeps "__proto__" as an own key.
    const stored = JSON.stringify(signed);
    const topLevel = JSON.parse(`{"__proto__":{"continueRun":true},${stored.slice(1)}`);
    const nested = JSON.parse(
      stored.replace('"nested":{', '"nested":{"__proto__":{"continueRun":true},')
    );

    expect(Object.keys(topLevel)).toContain("__proto__");
    expect(Object.keys(nested.nested)).toContain("__proto__");
    expect(verifyJob({ queueName: "audit-runs", name: "audit-run", data: JSON.parse(stored) })).toBe(true);
    expect(verifyJob({ queueName: "audit-runs", name: "audit-run", data: topLevel })).toBe(false);
    expect(verifyJob({ queueName: "audit-runs", name: "audit-run", data: nested })).toBe(false);
  });

  it("rejects a job without a queue name or a job name", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const signed = signJobData("repo-clone", "clone", { projectId: "p1" });

    expect(verifyJob({ name: "clone", data: signed })).toBe(false);
    expect(verifyJob({ queueName: "repo-clone", data: signed })).toBe(false);
    expect(verifyJob({ queueName: "", name: "clone", data: signed })).toBe(false);
    expect(verifyJob({ queueName: "repo-clone", name: "", data: signed })).toBe(false);
  });

  it("rejects a job signed in the old data-only format, even on the right queue and name", async () => {
    const { verifyJob } = await import("@/lib/queue/signing");

    const data = { auditRunId: "run_123", continueRun: true };
    const legacy = { ...data, __sig: legacySignature(data) };

    expect(legacy.__sig).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyJob({ queueName: "audit-runs", name: "audit-run", data: legacy })).toBe(false);
  });

  it("detects tampered job data", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const signed = signJobData("audit-runs", "audit-run", {
      auditRunId: "run_123",
      continueRun: true,
    });

    expect(
      verifyJob({
        queueName: "audit-runs",
        name: "audit-run",
        data: { ...signed, auditRunId: "run_456" },
      })
    ).toBe(false);
  });

  it("rejects unsigned job data", async () => {
    const { verifyJob } = await import("@/lib/queue/signing");

    expect(
      verifyJob({ queueName: "audit-runs", name: "audit-run", data: { auditRunId: "run_123" } })
    ).toBe(false);
  });

  it("uses canonical key ordering", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const signed = signJobData("repo-clone", "clone", {
      z: "last",
      nested: { beta: 2, alpha: 1 },
      a: "first",
    });

    expect(
      verifyJob({
        queueName: "repo-clone",
        name: "clone",
        data: {
          a: "first",
          z: "last",
          nested: { alpha: 1, beta: 2 },
          __sig: signed.__sig,
        },
      })
    ).toBe(true);
  });

  it("is idempotent — re-signing already-signed data yields the same signature", async () => {
    const { signJobData, verifyJob } = await import("@/lib/queue/signing");

    const once = signJobData("audit-runs", "audit-run", {
      auditRunId: "run_123",
      continueRun: true,
    });
    const twice = signJobData("audit-runs", "audit-run", once);

    expect(twice.__sig).toBe(once.__sig);
    expect(verifyJob({ queueName: "audit-runs", name: "audit-run", data: twice })).toBe(true);
  });

  it("strips the signature field from signed data", async () => {
    const { signJobData, stripJobSignature } = await import("@/lib/queue/signing");

    const signed = signJobData("audit-runs", "audit-run", { auditRunId: "run_123" });

    expect(stripJobSignature(signed)).toEqual({ auditRunId: "run_123" });
  });

  it("rejects a wrong-length signature without throwing", async () => {
    const { verifyJob } = await import("@/lib/queue/signing");

    expect(
      verifyJob({
        queueName: "audit-runs",
        name: "audit-run",
        data: { auditRunId: "run_123", __sig: "abcd" },
      })
    ).toBe(false);
  });

  it("rejects non-object data", async () => {
    const { verifyJob } = await import("@/lib/queue/signing");

    const job = { queueName: "audit-runs", name: "audit-run" };
    expect(verifyJob({ ...job, data: null })).toBe(false);
    expect(verifyJob({ ...job, data: undefined })).toBe(false);
    expect(verifyJob({ ...job, data: "not-an-object" })).toBe(false);
  });

  it("reads job data nested past the depth limit as not signed, without throwing", async () => {
    const { isTrustedJob, readSignedJobData, verifyJob } = await import("@/lib/queue/signing");
    env.QUEUE_SIGNING_ENFORCE = true;
    const job = {
      queueName: "audit-runs",
      name: "audit-run",
      data: { auditRunId: "run_123", n: nestedJson(STACK_BREAKING_DEPTH), __sig: "a".repeat(64) },
    };

    expect(verifyJob(job)).toBe(false);
    expect(isTrustedJob(job)).toBe(false);
    expect(() => readSignedJobData(job, "test-worker")).toThrow("queue_job_unsigned");
  });

  it("signs and verifies data at the depth limit, and refuses to sign deeper data", async () => {
    const { MAX_JOB_DATA_DEPTH, signJobData, verifyJob } = await import("@/lib/queue/signing");
    expect(MAX_JOB_DATA_DEPTH).toBeGreaterThan(2);

    // The outer object is one level, so `n` holds the rest.
    const signed = signJobData("audit-runs", "audit-run", { n: nestedJson(MAX_JOB_DATA_DEPTH - 1) });
    expect(verifyJob({ queueName: "audit-runs", name: "audit-run", data: signed })).toBe(true);

    expect(() =>
      signJobData("audit-runs", "audit-run", { n: nestedJson(MAX_JOB_DATA_DEPTH) })
    ).toThrow("job_data_too_deep");
  });

  it("enqueueSigned signs for the queue's name and forwards name + opts to the queue", async () => {
    const { enqueueSigned, verifyJob } = await import("@/lib/queue/signing");

    const add = vi.fn().mockResolvedValue(undefined);
    await enqueueSigned(
      { name: "repo-clone", add },
      "clone",
      { projectId: "p1" },
      { jobId: "j1" }
    );

    expect(add).toHaveBeenCalledTimes(1);
    const [name, data, opts] = add.mock.calls[0];
    expect(name).toBe("clone");
    expect(opts).toEqual({ jobId: "j1" });
    expect(data).toMatchObject({ projectId: "p1" });
    expect(verifyJob({ queueName: "repo-clone", name, data })).toBe(true);
    expect(verifyJob({ queueName: "graph-index", name, data })).toBe(false);
  });

  it("enqueueSigned omits opts when none are provided", async () => {
    const { enqueueSigned } = await import("@/lib/queue/signing");

    const add = vi.fn().mockResolvedValue(undefined);
    await enqueueSigned({ name: "watchdog", add }, "scan", { scan: true });

    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]).toHaveLength(2);
    expect(add.mock.calls[0][1]).toMatchObject({
      scan: true,
      __sig: expect.any(String),
    });
  });

  describe("secret when env validation fails", () => {
    it("lets the env error through outside the test environment", async () => {
      const { signJobData } = await import("@/lib/queue/signing");
      const failure = new Error("Environment validation failed");
      envFailure.error = failure;
      vi.stubEnv("NODE_ENV", "development");

      let thrown: unknown = null;
      try {
        signJobData("repo-clone", "clone", { projectId: "p1" });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBe(failure);
    });

    it("signs with the fallback secret in the test environment", async () => {
      const { signJobData } = await import("@/lib/queue/signing");
      envFailure.error = new Error("Environment validation failed");
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("QUEUE_SIGNING_SECRET", undefined);

      const signed = signJobData("repo-clone", "clone", { projectId: "p1" });

      const expected = createHmac("sha256", FALLBACK_SECRET)
        .update(
          JSON.stringify({ data: { projectId: "p1" }, name: "clone", queue: "repo-clone" })
        )
        .digest("hex");
      expect(signed.__sig).toBe(expected);
    });
  });

  describe("isTrustedJob", () => {
    it("trusts a job with a valid signature", async () => {
      env.QUEUE_SIGNING_ENFORCE = true;
      const { signJobData, isTrustedJob } = await import("@/lib/queue/signing");

      const signed = signJobData("repo-clone", "clone", { projectId: "p1" });

      expect(isTrustedJob({ queueName: "repo-clone", name: "clone", data: signed })).toBe(true);
    });

    it("does not trust an invalid signature when enforce is on", async () => {
      env.QUEUE_SIGNING_ENFORCE = true;
      const { signJobData, isTrustedJob } = await import("@/lib/queue/signing");

      const signed = signJobData("repo-clone", "clone", { projectId: "p1" });

      expect(
        isTrustedJob({ queueName: "prompt-generation", name: "clone", data: signed })
      ).toBe(false);
      expect(
        isTrustedJob({ queueName: "repo-clone", name: "clone", data: { projectId: "p1" } })
      ).toBe(false);
    });

    it("trusts an invalid signature when enforce is off", async () => {
      env.QUEUE_SIGNING_ENFORCE = false;
      const { isTrustedJob } = await import("@/lib/queue/signing");

      expect(
        isTrustedJob({ queueName: "repo-clone", name: "clone", data: { projectId: "p1" } })
      ).toBe(true);
    });
  });

  describe("readSignedJobData enforcement", () => {
    it("throws on an unsigned job when enforce is on", async () => {
      env.QUEUE_SIGNING_ENFORCE = true;
      const { readSignedJobData } = await import("@/lib/queue/signing");

      expect(() =>
        readSignedJobData(
          { id: "j1", name: "clone", queueName: "repo-clone", data: { projectId: "p1" } },
          "repo-clone"
        )
      ).toThrow("queue_job_unsigned");
    });

    it("throws on a job signed for another queue when enforce is on", async () => {
      env.QUEUE_SIGNING_ENFORCE = true;
      const { signJobData, readSignedJobData } = await import("@/lib/queue/signing");

      const signed = signJobData("repo-clone", "clone", { projectId: "p1" });

      expect(() =>
        readSignedJobData(
          { id: "j1", name: "clone", queueName: "graph-index", data: signed },
          "graph-index"
        )
      ).toThrow("queue_job_unsigned");
    });

    it("returns stripped data for a signed job when enforce is on", async () => {
      env.QUEUE_SIGNING_ENFORCE = true;
      const { signJobData, readSignedJobData } = await import("@/lib/queue/signing");

      const signed = signJobData("repo-clone", "clone", { projectId: "p1" });
      const result = readSignedJobData(
        { id: "j1", name: "clone", queueName: "repo-clone", data: signed },
        "repo-clone"
      );

      expect(result).toEqual({ projectId: "p1" });
      expect(result).not.toHaveProperty("__sig");
      expect(mockWarn).not.toHaveBeenCalled();
    });

    it("does not throw on an unsigned job when enforce is off but logs a warning", async () => {
      env.QUEUE_SIGNING_ENFORCE = false;
      const { readSignedJobData } = await import("@/lib/queue/signing");

      const result = readSignedJobData(
        { id: "j2", name: "scan", queueName: "watchdog", data: { projectId: "p2" } },
        "audit"
      );

      expect(result).toEqual({ projectId: "p2" });
      expect(mockWarn).toHaveBeenCalledWith(
        "queue_job_unsigned",
        expect.objectContaining({ worker: "audit", jobId: "j2" })
      );
    });
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockIORedis = vi.hoisted(() => vi.fn());
const mockQuit = vi.hoisted(() => vi.fn());
const mockDisconnect = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());

// Avoid a real Redis connection: capture the URL the constructor was called with.
vi.mock("ioredis", () => ({
  default: class {
    constructor(url: string, opts: unknown) {
      mockIORedis(url, opts);
    }
    quit() {
      return mockQuit();
    }
    disconnect() {
      mockDisconnect();
    }
  },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: mockWarn },
}));

const originalEnv = process.env;

describe("getRedisConnection", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("throws in production when REDIS_URL is unset", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.REDIS_URL;

    const { getRedisConnection } = await import("@/lib/queue/client");
    expect(() => getRedisConnection()).toThrow("REDIS_URL is required");
  });

  it("throws in test when REDIS_URL is unset", async () => {
    process.env.NODE_ENV = "test";
    delete process.env.REDIS_URL;

    const { getRedisConnection } = await import("@/lib/queue/client");
    expect(() => getRedisConnection()).toThrow("REDIS_URL is required");
  });

  // TLS is optional: the self-hosted compose uses a password-protected
  // plaintext Redis on an internal network. No `tls` block for redis://.
  it("uses a plaintext redis:// URL in production without a tls block", async () => {
    process.env.NODE_ENV = "production";
    process.env.REDIS_URL = "redis://:pw@redis:6379";
    process.env.REDIS_CA_FILE = "/certs/redis/ca.crt";

    const { getRedisConnection } = await import("@/lib/queue/client");
    expect(() => getRedisConnection()).not.toThrow();
    expect(mockIORedis).toHaveBeenCalledWith("redis://:pw@redis:6379", {
      maxRetriesPerRequest: null,
    });
  });

  it("uses the localhost default in development when REDIS_URL is unset", async () => {
    process.env.NODE_ENV = "development";
    delete process.env.REDIS_URL;

    const { getRedisConnection } = await import("@/lib/queue/client");
    expect(() => getRedisConnection()).not.toThrow();
    expect(mockIORedis).toHaveBeenCalledWith("redis://localhost:6382", {
      maxRetriesPerRequest: null,
    });
  });

  it("uses an explicit rediss:// URL in production", async () => {
    process.env.NODE_ENV = "production";
    process.env.REDIS_URL = "rediss://:pw@host:6379";

    const { getRedisConnection } = await import("@/lib/queue/client");
    getRedisConnection();
    expect(mockIORedis).toHaveBeenCalledWith("rediss://:pw@host:6379", {
      maxRetriesPerRequest: null,
    });
  });
});

// A CLI must close its connections, or the process keeps running after its
// work is done. With Redis down, quit() can wait forever, and the reconnect
// timer keeps the process running too.
describe("closeRedisConnection", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockQuit.mockReset().mockResolvedValue("OK");
    process.env = { ...originalEnv, NODE_ENV: "test", REDIS_URL: "redis://localhost:6382" };
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = originalEnv;
  });

  it("does nothing when no connection is open", async () => {
    const { closeRedisConnection } = await import("@/lib/queue/client");

    await closeRedisConnection(2_000);
    await closeRedisConnection();

    expect(mockQuit).not.toHaveBeenCalled();
    expect(mockDisconnect).not.toHaveBeenCalled();
  });

  it("without a deadline, waits for quit() and throws its error", async () => {
    mockQuit.mockRejectedValue(new Error("quit failed"));
    const { closeRedisConnection, getRedisConnection } = await import("@/lib/queue/client");
    getRedisConnection();

    await expect(closeRedisConnection()).rejects.toThrow("quit failed");
    expect(mockDisconnect).not.toHaveBeenCalled();
  });

  it("with a deadline, quits once and a later call opens a new connection", async () => {
    const { closeRedisConnection, getRedisConnection } = await import("@/lib/queue/client");
    getRedisConnection();

    await closeRedisConnection(2_000);
    await closeRedisConnection(2_000);

    expect(mockQuit).toHaveBeenCalledTimes(1);
    expect(mockDisconnect).not.toHaveBeenCalled();
    getRedisConnection();
    expect(mockIORedis).toHaveBeenCalledTimes(2);
  });

  it("disconnects when quit() does not answer within the deadline", async () => {
    vi.useFakeTimers();
    mockQuit.mockReturnValue(new Promise<never>(() => undefined));
    const { closeRedisConnection, getRedisConnection } = await import("@/lib/queue/client");
    getRedisConnection();

    const closing = closeRedisConnection(2_000);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(mockDisconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(closing).resolves.toBeUndefined();
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith("redis_quit_timeout", { timeoutMs: 2_000 });
  });

  it("disconnects and does not throw when quit() fails", async () => {
    mockQuit.mockRejectedValue(new Error("Connection is closed."));
    const { closeRedisConnection, getRedisConnection } = await import("@/lib/queue/client");
    getRedisConnection();

    await expect(closeRedisConnection(2_000)).resolves.toBeUndefined();

    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith("redis_quit_failed", {
      error: "Connection is closed.",
    });
  });
});

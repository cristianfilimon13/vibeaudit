import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const auth = vi.fn();
  const createAppAuth = vi.fn(() => auth);
  const octokit = vi.fn(function MockOctokit(
    this: { options: unknown },
    options: unknown
  ) {
    this.options = options;
  });
  // An in-memory Redis: the cache, the lock and the generation counter all read
  // and write the same map, so a test sees the keys the client really uses.
  const store = new Map<string, string>();
  const redis = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes("NX") && store.has(key)) return null;
      store.set(key, value);
      return "OK";
    }),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    incr: vi.fn(async (key: string) => {
      const next = Number(store.get(key) ?? "0") + 1;
      store.set(key, String(next));
      return next;
    }),
  };
  const getRedisConnection = vi.fn(() => redis);
  const log = {
    debug: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
    auth: vi.fn(),
  };

  return {
    auth,
    createAppAuth,
    octokit,
    store,
    redis,
    getRedisConnection,
    log,
  };
});

vi.mock("@octokit/auth-app", () => ({
  createAppAuth: mocks.createAppAuth,
}));

vi.mock("@octokit/rest", () => ({
  Octokit: mocks.octokit,
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: mocks.getRedisConnection,
}));

vi.mock("@/lib/logger", () => ({
  log: mocks.log,
}));

const REPOSITORY_SCOPE = { kind: "repository", repositoryId: 456n } as const;
const INSTALLATION_SCOPE = { kind: "installation" } as const;
const REPOSITORY_KEY = "gh:install:123:g0:repo:456:token";
const INSTALLATION_KEY = "gh:install:123:g0:token";

function requestError(status: number) {
  return Object.assign(new Error(`GitHub answered ${status}`), { status });
}

function everyWarning(): string {
  return JSON.stringify(mocks.log.warn.mock.calls);
}

describe("github app-client", () => {
  const originalEnv = process.env;
  const privateKeyPem = "-----BEGIN PRIVATE KEY-----\ntest-key\n-----END PRIVATE KEY-----";
  const privateKeyBase64 = Buffer.from(privateKeyPem, "utf8").toString("base64");

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.store.clear();
    process.env = { ...originalEnv };
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "app-client-test-auth-secret-of-32-chars-or-more";
    process.env.GITHUB_APP_ID = "12345";
    process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = privateKeyBase64;
    process.env.GITHUB_APP_CLIENT_ID = "Iv1.client";
    process.env.GITHUB_APP_CLIENT_SECRET = "client-secret";
    process.env.GITHUB_APP_WEBHOOK_SECRET = "webhook-secret";
    process.env.GITHUB_APP_SLUG = "vibeaudit";
    mocks.getRedisConnection.mockImplementation(() => mocks.redis);
    mocks.auth.mockResolvedValue({
      type: "token",
      tokenType: "installation",
      token: "fresh-token",
    });
  });

  describe("the token request", () => {
    it("asks for one repository with contents: read on a repository scope", async () => {
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, REPOSITORY_SCOPE)).resolves.toBe("fresh-token");

      expect(mocks.auth).toHaveBeenCalledWith({
        type: "installation",
        installationId: "123",
        repositoryIds: [456],
        permissions: { contents: "read" },
      });
    });

    it("asks for metadata: read without a repository filter on an installation scope", async () => {
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, INSTALLATION_SCOPE)).resolves.toBe("fresh-token");

      expect(mocks.auth).toHaveBeenCalledWith({
        type: "installation",
        installationId: "123",
        permissions: { metadata: "read" },
      });
      expect(mocks.auth.mock.calls[0][0]).not.toHaveProperty("repositoryIds");
    });

    it.each([404, 422])(
      "reads a %i on a repository token request as a disconnected source",
      async (status) => {
        mocks.auth.mockRejectedValueOnce(requestError(status));
        const { getInstallationToken } = await import("@/lib/github/app-client");
        const { SourceDisconnectedError } = await import("@/lib/github/errors");

        const minted = getInstallationToken(123n, REPOSITORY_SCOPE);

        await expect(minted).rejects.toBeInstanceOf(SourceDisconnectedError);
        await expect(minted).rejects.toMatchObject({ reason: "source_disconnected" });
        expect(mocks.store.has(REPOSITORY_KEY)).toBe(false);
      }
    );

    it("passes a 404 on an installation token request through unchanged", async () => {
      mocks.auth.mockRejectedValueOnce(requestError(404));
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, INSTALLATION_SCOPE)).rejects.toMatchObject({
        status: 404,
        name: "Error",
      });
    });

    it("passes another failure of a repository token request through unchanged", async () => {
      mocks.auth.mockRejectedValueOnce(requestError(500));
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, REPOSITORY_SCOPE)).rejects.toMatchObject({
        status: 500,
        name: "Error",
      });
    });
  });

  describe("the cache", () => {
    it.each(["generation", "read", "lock", "write", "release"])(
      "bounds a stalled %s while a project owns its checkout", async (command) => {
        const { getInstallationToken } = await import("@/lib/github/app-client");
        const stalled = new Promise<never>(() => {});
        if (command === "read") mocks.redis.get.mockResolvedValueOnce("0");
        if (command === "generation" || command === "read") mocks.redis.get.mockReturnValueOnce(stalled);
        if (command === "write") mocks.redis.set.mockResolvedValueOnce("OK");
        if (command === "write" || command === "lock") mocks.redis.set.mockReturnValueOnce(stalled);
        if (command === "release") mocks.redis.del.mockReturnValueOnce(stalled);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const result = getInstallationToken(123n, REPOSITORY_SCOPE);
          await vi.advanceTimersByTimeAsync(5_000);
          await expect(result).resolves.toBe("fresh-token");
          expect(mocks.auth).toHaveBeenCalledOnce();
          if (command === "generation") expect(mocks.redis.set).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      }, 2_000
    );

    it("keeps a repository token at a key with the generation and the repository", async () => {
      const { getInstallationToken } = await import("@/lib/github/app-client");
      const { decryptInstallationToken } = await import(
        "@/lib/crypto/installation-token-encryption"
      );

      await getInstallationToken(123n, REPOSITORY_SCOPE);

      expect(mocks.redis.get).toHaveBeenCalledWith("gh:install:123:gen");
      expect(mocks.redis.set).toHaveBeenCalledWith(
        REPOSITORY_KEY,
        expect.any(String),
        "EX",
        3000
      );
      const stored = mocks.store.get(REPOSITORY_KEY)!;
      expect(stored).not.toContain("fresh-token");
      expect(decryptInstallationToken(stored)).toBe("fresh-token");
    });

    it("keeps an installation token at a key with the generation only", async () => {
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await getInstallationToken(123n, INSTALLATION_SCOPE);

      expect(mocks.redis.set).toHaveBeenCalledWith(
        INSTALLATION_KEY,
        expect.any(String),
        "EX",
        3000
      );
      expect(mocks.store.get(INSTALLATION_KEY)).not.toContain("fresh-token");
    });

    it("reads the key of the current generation", async () => {
      mocks.store.set("gh:install:123:gen", "4");
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await getInstallationToken(123n, REPOSITORY_SCOPE);

      expect(mocks.store.has("gh:install:123:g4:repo:456:token")).toBe(true);
      expect(mocks.store.has(REPOSITORY_KEY)).toBe(false);
    });

    it("keeps one token per repository", async () => {
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await getInstallationToken(123n, REPOSITORY_SCOPE);
      await getInstallationToken(123n, { kind: "repository", repositoryId: 789n });

      expect(mocks.auth).toHaveBeenCalledTimes(2);
      expect(mocks.store.has(REPOSITORY_KEY)).toBe(true);
      expect(mocks.store.has("gh:install:123:g0:repo:789:token")).toBe(true);
    });

    it("returns the cached token without asking GitHub", async () => {
      const { encryptInstallationToken } = await import(
        "@/lib/crypto/installation-token-encryption"
      );
      mocks.store.set(REPOSITORY_KEY, encryptInstallationToken("cached-token"));
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, REPOSITORY_SCOPE)).resolves.toBe("cached-token");

      expect(mocks.auth).not.toHaveBeenCalled();
      expect(mocks.redis.set).not.toHaveBeenCalled();
    });

    it("reads a cached value that does not decrypt as a miss, and logs no value", async () => {
      const unreadable = "v1:bm90LWEtcmVhbC1jaXBoZXJ0ZXh0LWZvci10aGlzLWtleQ==";
      mocks.store.set(REPOSITORY_KEY, unreadable);
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, REPOSITORY_SCOPE)).resolves.toBe("fresh-token");

      expect(mocks.auth).toHaveBeenCalledTimes(1);
      expect(mocks.log.warn).toHaveBeenCalledWith(
        expect.stringContaining("does not decrypt"),
        expect.objectContaining({ installationId: "123", repositoryId: "456" })
      );
      expect(everyWarning()).not.toContain(unreadable);
      expect(everyWarning()).not.toContain("bm90LWEtcmVhbC1jaXBoZXJ0ZXh0");
    });

    it("reads a plaintext token left by an older version as a miss", async () => {
      mocks.store.set(REPOSITORY_KEY, "ghs_plaintextFromTheOldCache");
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, REPOSITORY_SCOPE)).resolves.toBe("fresh-token");

      expect(everyWarning()).not.toContain("ghs_plaintextFromTheOldCache");
    });

    it("reads a cached value written under another AUTH_SECRET as a miss", async () => {
      const { encryptInstallationToken } = await import(
        "@/lib/crypto/installation-token-encryption"
      );
      mocks.store.set(REPOSITORY_KEY, encryptInstallationToken("old-token"));
      process.env.AUTH_SECRET = "a-rotated-auth-secret-that-is-32-chars-long";
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, REPOSITORY_SCOPE)).resolves.toBe("fresh-token");
      expect(mocks.auth).toHaveBeenCalledTimes(1);
    });

    it("asks GitHub and writes nothing when Redis is unavailable", async () => {
      mocks.getRedisConnection.mockImplementation(() => {
        throw new Error("redis down");
      });
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, REPOSITORY_SCOPE)).resolves.toBe("fresh-token");

      expect(mocks.auth).toHaveBeenCalledTimes(1);
      expect(mocks.redis.set).not.toHaveBeenCalled();
      expect(mocks.log.warn).toHaveBeenCalled();
    });

    it("skips the cache when the generation cannot be read", async () => {
      mocks.store.set("gh:install:123:gen", "not-a-counter");
      const { getInstallationToken } = await import("@/lib/github/app-client");

      await expect(getInstallationToken(123n, REPOSITORY_SCOPE)).resolves.toBe("fresh-token");

      expect(mocks.redis.set).not.toHaveBeenCalled();
      expect(mocks.log.warn).toHaveBeenCalled();
    });
  });

  describe("invalidation", () => {
    it("increments the generation of the installation", async () => {
      const { invalidateInstallationToken } = await import("@/lib/github/app-client");

      await invalidateInstallationToken(123n);

      expect(mocks.redis.incr).toHaveBeenCalledWith("gh:install:123:gen");
      expect(mocks.redis.del).not.toHaveBeenCalled();
    });

    it("makes the next call read another key and ask GitHub for a new token", async () => {
      const { getInstallationToken, invalidateInstallationToken } = await import(
        "@/lib/github/app-client"
      );

      await getInstallationToken(123n, REPOSITORY_SCOPE);
      await invalidateInstallationToken(123n);
      mocks.auth.mockResolvedValueOnce({
        type: "token",
        tokenType: "installation",
        token: "second-token",
      });

      await expect(getInstallationToken(123n, REPOSITORY_SCOPE)).resolves.toBe("second-token");

      expect(mocks.auth).toHaveBeenCalledTimes(2);
      expect(mocks.redis.get).toHaveBeenCalledWith("gh:install:123:g1:repo:456:token");
      expect(mocks.store.has("gh:install:123:g1:repo:456:token")).toBe(true);
    });

    it("does not throw when Redis is unavailable", async () => {
      mocks.getRedisConnection.mockImplementation(() => {
        throw new Error("redis down");
      });
      const { invalidateInstallationToken } = await import("@/lib/github/app-client");

      await expect(invalidateInstallationToken(123n)).resolves.toBeUndefined();
      expect(mocks.log.warn).toHaveBeenCalled();
    });
  });

  it("retries a 401 with a fresh token when Redis stalls during invalidation", async () => {
    const { encryptInstallationToken } = await import("@/lib/crypto/installation-token-encryption");
    const { withInstallationAuth } = await import("@/lib/github/app-client");
    mocks.store.set(REPOSITORY_KEY, encryptInstallationToken("stale-token"));
    mocks.redis.incr.mockReturnValueOnce(new Promise(() => {}));
    const request = vi.fn().mockRejectedValueOnce(requestError(401)).mockResolvedValueOnce("ok");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = withInstallationAuth(123n, REPOSITORY_SCOPE, request);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(result).resolves.toBe("ok");
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[0][0]).toMatchObject({ options: { auth: "stale-token" } });
      expect(request.mock.calls[1][0]).toMatchObject({ options: { auth: "fresh-token" } });
      expect(mocks.auth).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  }, 2_000);

  it("creates an Octokit on the token of the scope", async () => {
    const { encryptInstallationToken } = await import(
      "@/lib/crypto/installation-token-encryption"
    );
    mocks.store.set(REPOSITORY_KEY, encryptInstallationToken("cached-token"));
    const { getInstallationOctokit } = await import("@/lib/github/app-client");

    await expect(getInstallationOctokit(123n, REPOSITORY_SCOPE)).resolves.toMatchObject({
      options: { auth: "cached-token", userAgent: "vibeaudit" },
    });
  });
});

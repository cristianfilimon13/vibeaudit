import { describe, it, expect, vi, beforeEach } from "vitest";

// Every Octokit construction in src/lib/github must run on the deadline fetch
// (createGithubFetch): a fresh 15 s signal per request that also covers the body.
// Octokit's own `request.timeout` is not enforced by @octokit/request, so it must
// not be relied on. We capture the options passed to the Octokit constructor and
// to createAppAuth.

const octokitCalls = vi.hoisted(() => ({
  options: [] as Array<Record<string, unknown>>,
  instances: [] as Array<{ request: unknown }>,
}));
const appAuthCalls = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    readonly request = vi.fn();
    constructor(options: Record<string, unknown>) {
      octokitCalls.options.push(options);
      octokitCalls.instances.push(this);
    }
  },
}));
vi.mock("@octokit/auth-app", () => ({
  createAppAuth: (options: Record<string, unknown>) => {
    appAuthCalls.options.push(options);
    return async () => ({ type: "token", tokenType: "installation", token: "minted-token" });
  },
}));

vi.mock("@/lib/env", () => ({
  isGithubAppEnabled: () => true,
  getGithubAppPrivateKey: () => "pk",
  validateEnv: () => ({
    GITHUB_APP_ID: "1",
    GITHUB_APP_CLIENT_ID: "cid",
    GITHUB_APP_CLIENT_SECRET: "secret",
  }),
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiError: vi.fn() },
}));
vi.mock("@/lib/crypto/token-encryption", () => ({ maskToken: () => "ghp_***" }));

const mockRedis = vi.hoisted(() => ({
  get: vi.fn(async () => null),
  set: vi.fn(async () => "OK"),
  del: vi.fn(async () => 1),
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => mockRedis }));

import { encryptInstallationToken } from "@/lib/crypto/installation-token-encryption";
import {
  getAppOctokit,
  getInstallationOctokit,
  getInstallationToken,
} from "@/lib/github/app-client";
import { createUserOctokit } from "@/lib/github/client";

function expectDeadlineFetch(options: Record<string, unknown>) {
  // Only `fetch`: no `timeout` key that would read as a deadline.
  expect(options.request).toEqual({ fetch: expect.any(Function) });
  expect((options.request as { fetch: unknown }).fetch).not.toBe(globalThis.fetch);
}

beforeEach(() => {
  octokitCalls.options.length = 0;
  octokitCalls.instances.length = 0;
  appAuthCalls.options.length = 0;
  vi.clearAllMocks();
});

describe("Octokit deadline fetch", () => {
  it("getAppOctokit constructs with request.fetch", () => {
    getAppOctokit();
    expect(octokitCalls.options).toHaveLength(1);
    expectDeadlineFetch(octokitCalls.options[0]);
  });

  it("getInstallationOctokit constructs with request.fetch", async () => {
    // The generation counter, then the cached token of the scope.
    mockRedis.get
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(encryptInstallationToken("cached-token") as never);
    await getInstallationOctokit(42, { kind: "installation" });
    expect(octokitCalls.options).toHaveLength(1);
    expectDeadlineFetch(octokitCalls.options[0]);
  });

  it("createUserOctokit constructs with request.fetch", () => {
    createUserOctokit("ghp_token");
    expect(octokitCalls.options).toHaveLength(1);
    expectDeadlineFetch(octokitCalls.options[0]);
  });

  it("createUserOctokit accepts a caller signal and still constructs with request.fetch", () => {
    createUserOctokit("ghp_token", { signal: new AbortController().signal });
    expect(octokitCalls.options).toHaveLength(1);
    expectDeadlineFetch(octokitCalls.options[0]);
  });

  it("the installation-token mint runs on an Octokit request with the deadline fetch", async () => {
    await expect(getInstallationToken(42, { kind: "installation" })).resolves.toBe(
      "minted-token"
    );

    expect(octokitCalls.options).toHaveLength(1);
    expect(octokitCalls.options[0].userAgent).toBe("vibeaudit");
    expectDeadlineFetch(octokitCalls.options[0]);
    expect(appAuthCalls.options).toHaveLength(1);
    expect(appAuthCalls.options[0].request).toBe(octokitCalls.instances[0].request);
    expect(appAuthCalls.options[0]).toMatchObject({ appId: "1", clientId: "cid" });
  });
});

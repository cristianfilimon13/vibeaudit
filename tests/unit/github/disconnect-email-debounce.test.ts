import { describe, it, expect, vi, beforeEach } from "vitest";

// A burst of disconnect events for the same installation within
// the debounce window sends exactly one email, while project disconnect writes
// run for every event. Redis outage → fail-open (email allowed).

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(async () => ({ sent: true })),
  invalidateInstallationToken: vi.fn(async () => undefined),
  syncInstallationRepositories: vi.fn(async () => undefined),
  findUnique: vi.fn(),
  updateManyAndReturn: vi.fn(),
  update: vi.fn(async () => ({})),
}));

const redisState = vi.hoisted(() => ({ store: new Map<string, string>(), fail: false }));
const mockRedis = vi.hoisted(() => ({
  set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
    if (redisState.fail) throw new Error("redis down");
    if (args.includes("NX") && redisState.store.has(k)) return null;
    redisState.store.set(k, v);
    return "OK";
  }),
}));

vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => mockRedis }));
vi.mock("@/lib/notifications/send-source-disconnected-email", () => ({
  sendSourceDisconnectedEmail: mocks.sendEmail,
}));
vi.mock("@/lib/github/app-client", () => ({
  getInstallationOctokit: vi.fn(),
  invalidateInstallationToken: mocks.invalidateInstallationToken,
}));
vi.mock("@/lib/github/repo-cache", () => ({
  syncInstallationRepositories: mocks.syncInstallationRepositories,
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    githubInstallation: { findUnique: mocks.findUnique, update: mocks.update },
    project: { updateManyAndReturn: mocks.updateManyAndReturn },
  },
}));

import { handleInstallation } from "@/lib/github/webhook-handlers";

const deletedPayload = {
  action: "deleted",
  installation: {
    id: 42,
    account: { id: 1, login: "octocat", type: "Organization" },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  redisState.store.clear();
  redisState.fail = false;
  mocks.findUnique.mockResolvedValue({
    id: "inst-db-1",
    userId: "user-1",
    accountLogin: "octocat",
  });
  mocks.updateManyAndReturn.mockResolvedValue([{ id: "proj-1", name: "Repo" }]);
});

describe("disconnect-email cross-event debounce", () => {
  it("sends exactly one email for two quick disconnect events; updates both times", async () => {
    await handleInstallation(deletedPayload);
    await handleInstallation(deletedPayload);

    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.updateManyAndReturn).toHaveBeenCalledTimes(2);
  });

  it("fails open and sends when Redis is unavailable", async () => {
    redisState.fail = true;

    await handleInstallation(deletedPayload);
    await handleInstallation(deletedPayload);

    expect(mocks.sendEmail).toHaveBeenCalledTimes(2);
  });
});

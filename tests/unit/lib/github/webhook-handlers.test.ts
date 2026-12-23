import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// In-memory rows behind the mocked Prisma client. The fake applies the `where`
// of updateManyAndReturn, so the tests see which projects a handler really
// disconnects, not only the shape of the query it sends.
interface FakeProject {
  id: string;
  name: string;
  userId: string;
  installationId: string | null;
  githubRepoId: bigint | null;
  deletedAt: Date | null;
  disconnectedAt: Date | null;
  disconnectReason: string | null;
}

interface FakeInstallation {
  id: string;
  installationId: bigint;
  userId: string;
  accountLogin: string;
  repositories: unknown;
  repositoriesSyncedAt: Date | null;
  suspendedAt: Date | null;
  deletedAt: Date | null;
}

const fakeDb = vi.hoisted(() => ({
  projects: [] as FakeProject[],
  installations: [] as FakeInstallation[],
}));

const mockInstallationFindUnique = vi.hoisted(() => vi.fn());
const mockInstallationUpdate = vi.hoisted(() => vi.fn());
const mockProjectUpdateManyAndReturn = vi.hoisted(() => vi.fn());
const mockQueryRaw = vi.hoisted(() => vi.fn());

// Only the calls the handlers send: a write the fake does not list throws.
vi.mock("@/lib/prisma", () => {
  const client = {
    githubInstallation: {
      findUnique: (...args: unknown[]) => mockInstallationFindUnique(...args),
      update: (...args: unknown[]) => mockInstallationUpdate(...args),
    },
    project: {
      updateManyAndReturn: (...args: unknown[]) => mockProjectUpdateManyAndReturn(...args),
    },
    $queryRaw: (...args: unknown[]) => mockQueryRaw(...args),
    $transaction: async (fn: (tx: unknown) => unknown) => fn(client),
  };
  return { prisma: client };
});

const mockWithInstallationAuth = vi.hoisted(() => vi.fn());
const mockInvalidateInstallationToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/app-client", () => ({
  withInstallationAuth: (...args: unknown[]) => mockWithInstallationAuth(...args),
  invalidateInstallationToken: (...args: unknown[]) =>
    mockInvalidateInstallationToken(...args),
}));

// The disconnect-email debounce uses Redis SET NX. In-memory fake
// with NX semantics so a single event sends exactly one email.
const redisState = vi.hoisted(() => ({ store: new Map<string, string>() }));
const mockRedis = vi.hoisted(() => ({
  set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
    if (args.includes("NX") && redisState.store.has(k)) return null;
    redisState.store.set(k, v);
    return "OK";
  }),
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => mockRedis }));

// Every GitHub call leaves through the installation seam above or through the
// global fetch (Octokit and the user-token path use it). The stub answers, so
// a stray call fails the "no GitHub call" assertions, not a later step.
const mockFetch = vi.hoisted(() => vi.fn());

const mockSendSourceDisconnectedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-source-disconnected-email", () => ({
  sendSourceDisconnectedEmail: (...args: unknown[]) =>
    mockSendSourceDisconnectedEmail(...args),
}));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  apiCall: vi.fn(),
  apiError: vi.fn(),
  auth: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({
  log: mockLog,
}));

import {
  handleInstallation,
  handleInstallationRepositories,
} from "@/lib/github/webhook-handlers";

type Where = Record<string, unknown>;

function matchesWhere(row: object, where: Where): boolean {
  const record = row as Record<string, unknown>;
  return Object.entries(where).every(([key, condition]) => {
    if (
      condition !== null &&
      typeof condition === "object" &&
      !(condition instanceof Date) &&
      "in" in condition
    ) {
      return (condition as { in: unknown[] }).in.includes(record[key]);
    }
    return record[key] === condition;
  });
}

function pick(row: object, select?: Record<string, boolean>) {
  if (!select) return { ...row };
  const record = row as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(select)
      .filter((key) => select[key])
      .map((key) => [key, record[key]])
  );
}

function project(overrides: Partial<FakeProject> & Pick<FakeProject, "id">): FakeProject {
  return {
    name: overrides.id,
    userId: "user-1",
    installationId: "db-install",
    githubRepoId: 1001n,
    deletedAt: null,
    disconnectedAt: null,
    disconnectReason: null,
    ...overrides,
  };
}

function projectById(id: string): FakeProject {
  const row = fakeDb.projects.find((candidate) => candidate.id === id);
  if (!row) throw new Error(`No fake project ${id}`);
  return row;
}

function installationRow(): FakeInstallation {
  const row = fakeDb.installations.find((candidate) => candidate.id === "db-install");
  if (!row) throw new Error("No fake installation");
  return row;
}

const EARLIER = new Date("2026-11-01T00:00:00.000Z");
const SYNCED_AT = new Date("2026-12-01T00:00:00.000Z");

function payload(action: string) {
  return {
    action,
    installation: {
      id: 123,
      account: {
        id: 501,
        login: "acme",
        type: "Organization",
      },
    },
    sender: {
      id: 42,
      login: "octocat",
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  redisState.store.clear();

  fakeDb.installations = [
    {
      id: "db-install",
      installationId: 123n,
      userId: "user-1",
      accountLogin: "acme",
      repositories: [
        { id: "1001", nameWithOwner: "acme/app", defaultBranch: "main", private: true },
        { id: "1002", nameWithOwner: "acme/api", defaultBranch: "main", private: true },
      ],
      repositoriesSyncedAt: SYNCED_AT,
      suspendedAt: null,
      deletedAt: null,
    },
  ];
  fakeDb.projects = [
    project({ id: "owner-app", name: "Owner app", githubRepoId: 1001n }),
    project({ id: "owner-api", name: "Owner api", githubRepoId: 1002n }),
    // Another user's project on the owner's installation (data from before the
    // single-owner rule). The webhooks must not touch it.
    project({ id: "other-app", name: "Other app", userId: "user-2", githubRepoId: 1001n }),
    project({ id: "owner-deleted", deletedAt: EARLIER }),
    project({
      id: "owner-already",
      disconnectedAt: EARLIER,
      disconnectReason: "REPO_REMOVED",
    }),
  ];

  mockInstallationFindUnique.mockImplementation(
    async ({ where, select }: { where: Where; select?: Record<string, boolean> }) => {
      const row = fakeDb.installations.find((candidate) => matchesWhere(candidate, where));
      return row ? pick(row, select) : null;
    }
  );
  mockInstallationUpdate.mockImplementation(
    async ({ where, data }: { where: Where; data: Partial<FakeInstallation> }) => {
      const row = fakeDb.installations.find((candidate) => matchesWhere(candidate, where));
      if (!row) throw new Error("Record to update not found");
      Object.assign(row, data);
      return { ...row };
    }
  );
  mockProjectUpdateManyAndReturn.mockImplementation(
    async ({
      where,
      data,
      select,
    }: {
      where: Where;
      data: Partial<FakeProject>;
      select?: Record<string, boolean>;
    }) => {
      const rows = fakeDb.projects.filter((row) => matchesWhere(row, where));
      for (const row of rows) Object.assign(row, data);
      return rows.map((row) => pick(row, select));
    }
  );
  mockQueryRaw.mockResolvedValue([]);
  mockWithInstallationAuth.mockImplementation(
    (_id: unknown, fn: (octokit: unknown) => unknown) => fn({ request: vi.fn() })
  );
  mockInvalidateInstallationToken.mockResolvedValue(undefined);
  mockSendSourceDisconnectedEmail.mockResolvedValue({ skipped: false });
  mockFetch.mockImplementation(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("handleInstallation", () => {
  it("writes nothing on created: the callback or the sync claims the installation", async () => {
    fakeDb.installations = [];

    await handleInstallation(payload("created"));

    expect(mockInstallationUpdate).not.toHaveBeenCalled();
    expect(mockProjectUpdateManyAndReturn).not.toHaveBeenCalled();
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(fakeDb.installations).toEqual([]);
    expect(mockLog.info).toHaveBeenCalledWith(
      expect.stringContaining("[GithubWebhook]"),
      expect.objectContaining({ installationId: "123" })
    );
  });

  it("disconnects only the owner's projects on deleted, and mails only those", async () => {
    await handleInstallation(payload("deleted"));

    expect(projectById("other-app")).toMatchObject({
      disconnectedAt: null,
      disconnectReason: null,
    });
    for (const id of ["owner-app", "owner-api"]) {
      expect(projectById(id)).toMatchObject({
        disconnectedAt: expect.any(Date),
        disconnectReason: "INSTALLATION_REMOVED",
      });
    }
    expect(projectById("owner-deleted")).toMatchObject({
      disconnectedAt: null,
      disconnectReason: null,
    });
    // An already disconnected project keeps its first reason and time.
    expect(projectById("owner-already")).toMatchObject({
      disconnectedAt: EARLIER,
      disconnectReason: "REPO_REMOVED",
    });

    expect(mockSendSourceDisconnectedEmail).toHaveBeenCalledOnce();
    expect(mockSendSourceDisconnectedEmail).toHaveBeenCalledWith({
      userId: "user-1",
      accountLogin: "acme",
      projects: [
        { id: "owner-app", name: "Owner app" },
        { id: "owner-api", name: "Owner api" },
      ],
    });
    expect(mockInstallationUpdate).toHaveBeenCalledWith({
      where: { id: "db-install" },
      data: { deletedAt: expect.any(Date), suspendedAt: null },
    });
  });

  it("sends no email on deleted when the owner has no connected project", async () => {
    fakeDb.projects = fakeDb.projects.filter((row) => row.userId !== "user-1");

    await handleInstallation(payload("deleted"));

    expect(projectById("other-app").disconnectedAt).toBeNull();
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
    expect(installationRow().deletedAt).toEqual(expect.any(Date));
  });

  it("purges the cached installation token on delete", async () => {
    await handleInstallation(payload("deleted"));

    expect(mockInvalidateInstallationToken).toHaveBeenCalledWith(123n);
  });

  it("purges the cached installation token on suspend", async () => {
    await handleInstallation(payload("suspend"));

    expect(mockInvalidateInstallationToken).toHaveBeenCalledWith(123n);
  });

  it("warns but does not throw for unknown deleted installations", async () => {
    fakeDb.installations = [];

    await expect(handleInstallation(payload("deleted"))).resolves.toBeUndefined();

    expect(mockLog.warn).toHaveBeenCalled();
    expect(mockProjectUpdateManyAndReturn).not.toHaveBeenCalled();
  });

  it("toggles suspendedAt for suspend and unsuspend actions", async () => {
    await handleInstallation(payload("suspend"));
    await handleInstallation(payload("unsuspend"));

    expect(mockInstallationUpdate).toHaveBeenNthCalledWith(1, {
      where: { id: "db-install" },
      data: { suspendedAt: expect.any(Date) },
    });
    expect(mockInstallationUpdate).toHaveBeenNthCalledWith(2, {
      where: { id: "db-install" },
      data: { suspendedAt: null },
    });
  });
});

describe("handleInstallationRepositories", () => {
  it("drops removed repos from the cache and disconnects the owner's projects on them, without a GitHub call", async () => {
    await handleInstallationRepositories({
      ...payload("removed"),
      repositories_removed: [{ id: 1001, full_name: "acme/app" }],
    });

    expect(installationRow().repositories).toEqual([
      { id: "1002", nameWithOwner: "acme/api", defaultBranch: "main", private: true },
    ]);
    expect(installationRow().repositoriesSyncedAt).toEqual(SYNCED_AT);

    expect(projectById("owner-app")).toMatchObject({
      disconnectedAt: expect.any(Date),
      disconnectReason: "REPO_REMOVED",
    });
    expect(projectById("owner-api").disconnectedAt).toBeNull();
    expect(projectById("other-app")).toMatchObject({
      disconnectedAt: null,
      disconnectReason: null,
    });
    expect(projectById("owner-already").disconnectedAt).toEqual(EARLIER);

    expect(mockSendSourceDisconnectedEmail).toHaveBeenCalledWith({
      userId: "user-1",
      accountLogin: "acme",
      projects: [{ id: "owner-app", name: "Owner app" }],
    });
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    // Repo removal leaves the installation (and its token) valid for the
    // remaining repos — the token cache must NOT be purged here.
    expect(mockInvalidateInstallationToken).not.toHaveBeenCalled();
  });

  it("marks the cache stale on added, without a GitHub call or a refill", async () => {
    await handleInstallationRepositories({
      ...payload("added"),
      repositories_added: [{ id: 1003, full_name: "acme/web" }],
    });

    expect(mockInstallationUpdate).toHaveBeenCalledOnce();
    expect(mockInstallationUpdate).toHaveBeenCalledWith({
      where: { id: "db-install" },
      data: { repositoriesSyncedAt: null },
    });
    expect(installationRow().repositories).toHaveLength(2);
    expect(mockProjectUpdateManyAndReturn).not.toHaveBeenCalled();
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("ignores repository events for a soft-deleted installation", async () => {
    installationRow().deletedAt = EARLIER;

    await handleInstallationRepositories({
      ...payload("removed"),
      repositories_removed: [{ id: 1001, full_name: "acme/app" }],
    });

    expect(mockLog.warn).toHaveBeenCalled();
    expect(mockInstallationUpdate).not.toHaveBeenCalled();
    expect(mockProjectUpdateManyAndReturn).not.toHaveBeenCalled();
  });
});

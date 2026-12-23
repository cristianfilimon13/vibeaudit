import { createHmac } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// In-memory rows for the installation handlers. The fake applies the `where`
// of each call, so the route tests see which rows a webhook really changes.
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

const mockWebhookDeliveryUpsert = vi.hoisted(() => vi.fn());
const mockWebhookDeliveryUpdate = vi.hoisted(() => vi.fn());
const mockInstallationWrite = vi.hoisted(() => vi.fn());
const mockProjectWrite = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => {
  type Where = Record<string, unknown>;
  const matches = (row: object, where: Where) =>
    Object.entries(where).every(([key, condition]) => {
      const value = (row as Record<string, unknown>)[key];
      if (condition !== null && typeof condition === "object" && !(condition instanceof Date)) {
        return (condition as { in: unknown[] }).in.includes(value);
      }
      return value === condition;
    });
  const pick = (row: object, select?: Record<string, boolean>) =>
    select
      ? Object.fromEntries(
          Object.keys(select).map((key) => [key, (row as Record<string, unknown>)[key]])
        )
      : { ...row };

  const client = {
    webhookDelivery: {
      upsert: (...args: unknown[]) => mockWebhookDeliveryUpsert(...args),
      update: (...args: unknown[]) => mockWebhookDeliveryUpdate(...args),
    },
    account: {
      findFirst: async () => ({ userId: "user-1" }),
    },
    githubInstallation: {
      findUnique: async ({ where, select }: { where: Where; select?: Record<string, boolean> }) => {
        const row = fakeDb.installations.find((candidate) => matches(candidate, where));
        return row ? pick(row, select) : null;
      },
      update: async (args: { where: Where; data: Partial<FakeInstallation> }) => {
        mockInstallationWrite("update", args);
        const row = fakeDb.installations.find((candidate) => matches(candidate, args.where));
        if (!row) throw new Error("Record to update not found");
        Object.assign(row, args.data);
        return { ...row };
      },
      upsert: async (args: unknown) => {
        mockInstallationWrite("upsert", args);
        return {};
      },
    },
    project: {
      updateManyAndReturn: async (args: {
        where: Where;
        data: Partial<FakeProject>;
        select?: Record<string, boolean>;
      }) => {
        mockProjectWrite("updateManyAndReturn", args);
        const rows = fakeDb.projects.filter((row) => matches(row, args.where));
        for (const row of rows) Object.assign(row, args.data);
        return rows.map((row) => pick(row, args.select));
      },
    },
    $queryRaw: async () => [],
    $transaction: async (fn: (tx: unknown) => unknown) => fn(client),
  };
  return { prisma: client };
});

// GitHub must never be called from a webhook: the two seams that reach it are
// the installation client and the global fetch (Octokit and the user-token
// path use it). The fetch stub answers, so a stray call fails the "no GitHub
// call" assertions, not a later step.
const mockWithInstallationAuth = vi.hoisted(() => vi.fn());
const mockInvalidateInstallationToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/app-client", () => ({
  withInstallationAuth: (...args: unknown[]) => mockWithInstallationAuth(...args),
  invalidateInstallationToken: (...args: unknown[]) =>
    mockInvalidateInstallationToken(...args),
}));
const mockFetch = vi.hoisted(() => vi.fn());

const mockSendSourceDisconnectedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-source-disconnected-email", () => ({
  sendSourceDisconnectedEmail: (...args: unknown[]) =>
    mockSendSourceDisconnectedEmail(...args),
}));

const redisState = vi.hoisted(() => ({ store: new Map<string, string>() }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    set: async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes("NX") && redisState.store.has(key)) return null;
      redisState.store.set(key, value);
      return "OK";
    },
  }),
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

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

// A test that needs an instance without the App clears the secret here.
const envState = vi.hoisted(() => ({
  webhookSecret: "webhook-secret" as string | undefined,
}));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ GITHUB_APP_WEBHOOK_SECRET: envState.webhookSecret }),
}));

const mockHandleInstallation = vi.hoisted(() => vi.fn());
const mockHandleInstallationRepositories = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/webhook-handlers", () => ({
  handleInstallation: (...args: unknown[]) => mockHandleInstallation(...args),
  handleInstallationRepositories: (...args: unknown[]) =>
    mockHandleInstallationRepositories(...args),
}));

import { POST } from "@/app/api/webhooks/github/route";

function signature(body: string) {
  return `sha256=${createHmac("sha256", "webhook-secret")
    .update(body)
    .digest("hex")}`;
}

// GitHub sends the length of the body in bytes.
function contentLength(body: string) {
  return String(Buffer.byteLength(body, "utf8"));
}

function request(body: string, event = "installation", deliveryId = "delivery-1") {
  return new NextRequest("http://localhost/api/webhooks/github", {
    method: "POST",
    headers: {
      "content-length": contentLength(body),
      "x-hub-signature-256": signature(body),
      "x-github-event": event,
      "x-github-delivery": deliveryId,
    },
    body,
  });
}

const MAX_BODY_BYTES = 5 * 1024 * 1024;

beforeEach(() => {
  vi.clearAllMocks();
  envState.webhookSecret = "webhook-secret";
  mockWebhookDeliveryUpsert.mockResolvedValue({ processedAt: null });
  mockWebhookDeliveryUpdate.mockResolvedValue({});
  mockHandleInstallation.mockResolvedValue(undefined);
  mockHandleInstallationRepositories.mockResolvedValue(undefined);
  mockFetch.mockImplementation(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/webhooks/github", () => {
  it("rejects invalid signatures", async () => {
    const body = JSON.stringify({ action: "created" });
    const req = new NextRequest("http://localhost/api/webhooks/github", {
      method: "POST",
      headers: {
        "content-length": contentLength(body),
        "x-hub-signature-256": "sha256=bad",
        "x-github-event": "installation",
        "x-github-delivery": "delivery-1",
      },
      body,
    });

    const res = await POST(req);

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(mockLog.warn).toHaveBeenCalledWith(
      "[GithubWebhook] Invalid signature",
      expect.objectContaining({ signature: expect.stringContaining("sha256=bad") })
    );
    expect(mockHandleInstallation).not.toHaveBeenCalled();
    expect(mockWebhookDeliveryUpsert).not.toHaveBeenCalled();
  });

  it("dispatches valid installation events and marks the delivery processed", async () => {
    const body = JSON.stringify({ action: "created" });

    const res = await POST(request(body, "installation", "delivery-1"));

    expect(res.status).toBe(200);
    expect(mockWebhookDeliveryUpsert).toHaveBeenCalledWith({
      where: { deliveryId: "delivery-1" },
      create: { deliveryId: "delivery-1", event: "installation" },
      update: {},
      select: { processedAt: true },
    });
    expect(mockHandleInstallation).toHaveBeenCalledWith({ action: "created" });
    expect(mockWebhookDeliveryUpdate).toHaveBeenCalledWith({
      where: { deliveryId: "delivery-1" },
      data: { processedAt: expect.any(Date) },
    });
  });

  it("replays previously processed deliveries as a no-op", async () => {
    const body = JSON.stringify({ action: "created" });
    mockWebhookDeliveryUpsert
      .mockResolvedValueOnce({ processedAt: null })
      .mockResolvedValueOnce({ processedAt: new Date() });

    const first = await POST(request(body, "installation", "delivery-1"));
    const second = await POST(request(body, "installation", "delivery-1"));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, duplicate: true });
    expect(mockHandleInstallation).toHaveBeenCalledTimes(1);
    expect(mockWebhookDeliveryUpdate).toHaveBeenCalledTimes(1);
  });

  it("re-runs the handler on redelivery when the prior dispatch failed", async () => {
    const body = JSON.stringify({ action: "created" });
    // Same deliveryId, both retries see processedAt === null because the first
    // dispatch threw before marking the row processed.
    mockWebhookDeliveryUpsert.mockResolvedValue({ processedAt: null });
    mockHandleInstallation
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(undefined);

    const first = await POST(request(body, "installation", "delivery-1"));
    const second = await POST(request(body, "installation", "delivery-1"));

    expect(first.status).toBe(500);
    expect(second.status).toBe(200);
    expect(mockHandleInstallation).toHaveBeenCalledTimes(2);
    expect(mockWebhookDeliveryUpdate).toHaveBeenCalledTimes(1);
  });

  it("ignores unknown event types", async () => {
    const body = JSON.stringify({ action: "opened" });

    const res = await POST(request(body, "check_run", "delivery-2"));

    expect(res.status).toBe(200);
    expect(mockHandleInstallation).not.toHaveBeenCalled();
  });

  it("acknowledges push/pull_request as a no-op without reserving a delivery row", async () => {
    for (const event of ["push", "pull_request"]) {
      const body = JSON.stringify({ ref: "refs/heads/main" });
      const res = await POST(request(body, event, `delivery-${event}`));

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, ignored: true });
    }
    // No WebhookDelivery row written for ignored events.
    expect(mockWebhookDeliveryUpsert).not.toHaveBeenCalled();
  });
});

// The route checks the secret, then the declared length, then reads the body,
// then checks its real size, and only then the signature.
describe("POST /api/webhooks/github check order", () => {
  function requestWithLength(body: string, length: string | null) {
    const headers: Record<string, string> = {
      "x-hub-signature-256": signature(body),
      "x-github-event": "installation",
      "x-github-delivery": "delivery-order",
    };
    if (length !== null) headers["content-length"] = length;
    return new NextRequest("http://localhost/api/webhooks/github", {
      method: "POST",
      headers,
      body,
    });
  }

  it.each([
    ["not set", undefined],
    ["blank", ""],
  ])(
    "answers 404 without reading the body or logging an error when the secret is %s",
    async (_name, secret) => {
      envState.webhookSecret = secret;
      const req = request(JSON.stringify({ action: "created" }));
      const readBody = vi.spyOn(req, "text");

      const res = await POST(req);

      expect(res.status).toBe(404);
      expect(readBody).not.toHaveBeenCalled();
      expect(mockLog.error).not.toHaveBeenCalled();
      expect(mockWebhookDeliveryUpsert).not.toHaveBeenCalled();
      expect(mockHandleInstallation).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["missing", null],
    ["not a number", "not-a-number"],
    ["over 5 MB", String(MAX_BODY_BYTES + 1)],
  ])(
    "answers 413 without reading the body when Content-Length is %s",
    async (_name, length) => {
      const req = requestWithLength(JSON.stringify({ action: "created" }), length);
      const readBody = vi.spyOn(req, "text");

      const res = await POST(req);

      expect(res.status).toBe(413);
      await expect(res.json()).resolves.toEqual({ error: "PAYLOAD_TOO_LARGE" });
      expect(readBody).not.toHaveBeenCalled();
      expect(mockLog.error).not.toHaveBeenCalled();
      expect(mockWebhookDeliveryUpsert).not.toHaveBeenCalled();
      expect(mockHandleInstallation).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["one-byte", "x", MAX_BODY_BYTES],
    // Under the cap in characters, over it in bytes.
    ["two-byte", "é", MAX_BODY_BYTES / 2],
  ])(
    "answers 413 when the %s body read is over 5 MB although Content-Length is small",
    async (_name, char, count) => {
      const body = JSON.stringify({ action: "created", pad: char.repeat(count) });
      expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(MAX_BODY_BYTES);
      const req = requestWithLength(body, "2");
      const readBody = vi.spyOn(req, "text");

      const res = await POST(req);

      expect(res.status).toBe(413);
      await expect(res.json()).resolves.toEqual({ error: "PAYLOAD_TOO_LARGE" });
      expect(readBody).toHaveBeenCalledOnce();
      expect(mockLog.error).not.toHaveBeenCalled();
      expect(mockWebhookDeliveryUpsert).not.toHaveBeenCalled();
      expect(mockHandleInstallation).not.toHaveBeenCalled();
    }
  );

  it("dispatches a signed body of exactly 5 MB", async () => {
    const empty = JSON.stringify({ action: "created", pad: "" });
    const pad = "x".repeat(MAX_BODY_BYTES - empty.length);
    const body = JSON.stringify({ action: "created", pad });
    expect(Buffer.byteLength(body, "utf8")).toBe(MAX_BODY_BYTES);

    const res = await POST(request(body, "installation", "delivery-cap"));

    expect(res.status).toBe(200);
    expect(mockHandleInstallation).toHaveBeenCalledWith({ action: "created", pad });
  });
});

// The route with the real installation handlers behind it. Only Prisma (the
// in-memory rows above), GitHub, Redis and the email are faked.
describe("POST /api/webhooks/github with the real installation handlers", () => {
  const EARLIER = new Date("2026-11-01T00:00:00.000Z");
  const SYNCED_AT = new Date("2026-12-01T00:00:00.000Z");

  function installationEvent(action: string, extra: Record<string, unknown> = {}) {
    return JSON.stringify({
      action,
      installation: { id: 123, account: { id: 501, login: "acme", type: "Organization" } },
      sender: { id: 42, login: "octocat" },
      ...extra,
    });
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

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("@/lib/github/webhook-handlers")>(
      "@/lib/github/webhook-handlers"
    );
    mockHandleInstallation.mockImplementation(actual.handleInstallation);
    mockHandleInstallationRepositories.mockImplementation(
      actual.handleInstallationRepositories
    );
    redisState.store.clear();
    mockInvalidateInstallationToken.mockResolvedValue(undefined);
    mockSendSourceDisconnectedEmail.mockResolvedValue({ skipped: false });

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
      project({ id: "other-app", name: "Other app", userId: "user-2", githubRepoId: 1001n }),
      project({ id: "owner-already", disconnectedAt: EARLIER, disconnectReason: "REPO_REMOVED" }),
    ];
  });

  it("installation.created writes nothing", async () => {
    fakeDb.installations = [];

    const res = await POST(request(installationEvent("created"), "installation", "d-created"));

    expect(res.status).toBe(200);
    expect(mockInstallationWrite).not.toHaveBeenCalled();
    expect(mockProjectWrite).not.toHaveBeenCalled();
    expect(fakeDb.installations).toEqual([]);
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("installation.deleted disconnects only the owner's projects and mails only those", async () => {
    const res = await POST(request(installationEvent("deleted"), "installation", "d-deleted"));

    expect(res.status).toBe(200);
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
    expect(fakeDb.installations[0].deletedAt).toEqual(expect.any(Date));
    expect(mockInvalidateInstallationToken).toHaveBeenCalledWith(123n);
  });

  it("installation_repositories.removed trims the cache and sets REPO_REMOVED, without a GitHub call", async () => {
    const body = installationEvent("removed", {
      repositories_removed: [{ id: 1001, full_name: "acme/app" }],
    });

    const res = await POST(request(body, "installation_repositories", "d-removed"));

    expect(res.status).toBe(200);
    expect(fakeDb.installations[0].repositories).toEqual([
      { id: "1002", nameWithOwner: "acme/api", defaultBranch: "main", private: true },
    ]);
    expect(projectById("owner-app")).toMatchObject({
      disconnectedAt: expect.any(Date),
      disconnectReason: "REPO_REMOVED",
    });
    expect(projectById("owner-api").disconnectedAt).toBeNull();
    expect(projectById("other-app").disconnectedAt).toBeNull();
    expect(mockSendSourceDisconnectedEmail).toHaveBeenCalledWith({
      userId: "user-1",
      accountLogin: "acme",
      projects: [{ id: "owner-app", name: "Owner app" }],
    });
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("installation_repositories.added only marks the cache stale", async () => {
    const body = installationEvent("added", {
      repositories_added: [{ id: 1003, full_name: "acme/web" }],
    });

    const res = await POST(request(body, "installation_repositories", "d-added"));

    expect(res.status).toBe(200);
    expect(mockInstallationWrite).toHaveBeenCalledOnce();
    expect(mockInstallationWrite).toHaveBeenCalledWith("update", {
      where: { id: "db-install" },
      data: { repositoriesSyncedAt: null },
    });
    expect(fakeDb.installations[0].repositoriesSyncedAt).toBeNull();
    expect(fakeDb.installations[0].repositories).toHaveLength(2);
    expect(mockProjectWrite).not.toHaveBeenCalled();
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

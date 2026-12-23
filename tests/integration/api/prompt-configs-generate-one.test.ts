import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));


const readActivity = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: readActivity }));
const acquireLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/project-lock", () => ({ acquireProjectLock: acquireLock }));
const releaseProject = vi.fn();
const projectSignal = new AbortController().signal;
beforeEach(() => {
  acquireLock.mockResolvedValue({ held: true, release: releaseProject, signal: projectSignal });
});

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockResolveAuditBackend = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
    },
    apiUsage: {
      aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a),
    },
  },
}));

const mockGenerateSinglePrompt = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined)
);

vi.mock("@/lib/audit/prompt-generator", () => ({
  generateSinglePrompt: (...a: unknown[]) => mockGenerateSinglePrompt(...a),
}));

// The CLI reads the working copy, never `project.repoPath`. The real
// FsWorkingCopyError class is kept.
const mockEnsureFsWorkingCopy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/fs-working-copy", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/repo/fs-working-copy")>();
  return {
    ...original,
    ensureFsWorkingCopy: (...a: unknown[]) => mockEnsureFsWorkingCopy(...a),
  };
});

// The launch gate is real; only the GitHub access check is mocked. Default: the
// access is confirmed, as for every filesystem project.
const mockCheckProjectGithubAccess = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-access", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/repo-access")>();
  return {
    ...original,
    checkProjectGithubAccess: (...a: unknown[]) => mockCheckProjectGithubAccess(...a),
  };
});

import { GET, POST } from "@/app/api/projects/[id]/prompt-configs/generate-one/route";
import { FsWorkingCopyError } from "@/lib/repo/fs-working-copy";

const session = { user: { id: "user-1", role: "ADMIN", isSuperAdmin: true } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (body: object) =>
  new NextRequest(
    "http://localhost/api/projects/p1/prompt-configs/generate-one",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_api",
    backend: "claude_api",
    source: "database",
  });
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    repoType: "filesystem",
    repoPath: "/repo",
    branch: "main",
  });
  mockEnsureFsWorkingCopy.mockResolvedValue("/clones/fs/p1");
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockCheckProjectGithubAccess.mockResolvedValue({ ok: true });
});

describe("single prompt generation with a shared checkout", () => {
  it.each(["run", "audit-one"])("never switches the working copy under a reserved %s", async (kind) => {
    readActivity.mockResolvedValueOnce({ kind, auditRunId: "other-branch-run" });
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));
    expect(acquireLock).toHaveBeenCalledBefore(readActivity);
    expect(readActivity).toHaveBeenCalledWith("p1");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "audit_in_progress" });
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
    expect(releaseProject).toHaveBeenCalledOnce();
  });

  it("refuses a busy project without building the copy", async () => {
    acquireLock.mockResolvedValueOnce({ held: false, release: releaseProject });
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("busy"));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "audit_in_progress" });
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
  });

  it.each(["success", "failure"])("holds the checkout until generation finishes with %s", async (outcome) => {
    let finish!: () => void;
    mockGenerateSinglePrompt.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
      finish = () => outcome === "success" ? resolve() : reject(new Error("failed"));
    }));
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("pending-" + outcome));
    expect(res.status).toBe(202);
    expect(acquireLock).toHaveBeenCalledOnce();
    expect(releaseProject).not.toHaveBeenCalled();
    finish();
    await flushBackground();
    expect(releaseProject).toHaveBeenCalledOnce();
  });

  it("releases ownership if preparing the copy fails", async () => {
    mockEnsureFsWorkingCopy.mockRejectedValueOnce(new FsWorkingCopyError("copy_failed", "failed"));
    expect((await POST(makeReq({ domain: "SECURITY" }), makeCtx("failed-copy"))).status).toBe(400);
    expect(releaseProject).toHaveBeenCalledOnce();
  });
});

describe("POST /api/projects/[id]/prompt-configs/generate-one — auth", () => {
  it.each([false, true])("refuses USER owners even with isSuperAdmin=%s", async (isSuperAdmin) => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER", isSuperAdmin } });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p-user"));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Admin access required" });
    expect(mockProjectFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "p-user", userId: "user-1", deletedAt: null },
    }));
    expect(mockResolveAuditBackend).not.toHaveBeenCalled();
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
    await flushBackground();
  });

  it("allows an ADMIN owner without super-admin rights to use the default engine", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "ADMIN", isSuperAdmin: false } });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p-admin"));

    expect(res.status).toBe(202);
    expect(mockGenerateSinglePrompt).toHaveBeenCalled();
    await flushBackground();
  });

  it("checks ownership before refusing the USER role", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER" } });
    mockProjectFindFirst.mockResolvedValue(null);

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(404);
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when project not owned by user", async () => {
    mockProjectFindFirst.mockResolvedValue(null);
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));
    expect(res.status).toBe(404);
  });
});

describe("GET /api/projects/[id]/prompt-configs/generate-one — auth", () => {
  it("allows the USER owner to read generation status", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER" } });
    const request = new NextRequest("http://localhost/api/projects/p1/prompt-configs/generate-one");

    const res = await GET(request, makeCtx("p-status"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "idle" });
    expect(mockProjectFindFirst).toHaveBeenCalledWith({
      where: { id: "p-status", userId: "user-1", deletedAt: null },
      select: { id: true },
    });
  });
});

describe("POST /api/projects/[id]/prompt-configs/generate-one — validation", () => {
  it("returns 400 on invalid domain", async () => {
    const res = await POST(makeReq({ domain: "BOGUS" }), makeCtx("p1"));
    expect(res.status).toBe(400);
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/[id]/prompt-configs/generate-one — cap enforcement", () => {
  it("returns 402 when cap would be exceeded", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("0.001"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe("CAP_EXCEEDED");
    expect(body.details).toMatchObject({
      effectiveCap: 0,
      projectedCost: expect.any(Number),
      cycleEnd: expect.any(String),
    });
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
  });

  it("ownership check runs before cap check (404 beats 402)", async () => {
    mockProjectFindFirst.mockResolvedValue(null);
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("0.00"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(404);
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
  });

  it("proceeds when under cap", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("100.00"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect(mockGenerateSinglePrompt).toHaveBeenCalledWith(
      "p1",
      "/clones/fs/p1",
      "main",
      "SECURITY",
      { engine: "claude_api", signal: projectSignal }
    );
  });

  it("skips cap enforcement for CLI prompt generation", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("0.001"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
    expect(mockGenerateSinglePrompt).toHaveBeenCalledWith(
      "p1",
      "/clones/fs/p1",
      "main",
      "SECURITY",
      { engine: "codex_cli", signal: projectSignal }
    );
  });

  it("uses the requested super-admin engine for single prompt generation", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });

    const res = await POST(
      makeReq({ domain: "SECURITY", engine: "codex_cli" }),
      makeCtx("p1")
    );

    expect(res.status).toBe(202);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith("codex_cli", {
      allowMissingApiKey: false,
    });
    expect(mockGenerateSinglePrompt).toHaveBeenCalledWith(
      "p1",
      "/clones/fs/p1",
      "main",
      "SECURITY",
      { engine: "codex_cli", signal: projectSignal }
    );
  });

  it("passes the working copy, not the source path, for a filesystem project", async () => {
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect(mockEnsureFsWorkingCopy).toHaveBeenCalledWith({
      projectId: "p1",
      sourcePath: "/repo",
      branch: "main",
    }, { signal: expect.any(AbortSignal) });
    expect(mockGenerateSinglePrompt.mock.calls[0][1]).toBe("/clones/fs/p1");
  });

  it("passes the managed clone, not the repo URL, for a GitHub project", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/me/repo.git",
      branch: "main",
    });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    const localPath = mockGenerateSinglePrompt.mock.calls[0][1] as string;
    expect(localPath).toMatch(/[\\/]p1$/);
    // The managed clone `<base>/p1`, not the filesystem working copy `<base>/fs/p1`.
    expect(localPath).not.toMatch(/[\\/]fs[\\/]p1$/);
    expect(localPath).not.toContain("github.com");
  });

  it("answers 400 with the error code and starts nothing when the working copy fails", async () => {
    mockEnsureFsWorkingCopy.mockRejectedValue(
      new FsWorkingCopyError("copy_failed", "ENOSPC: write /var/lib/vibeaudit/clones/fs/.p1.tmp/a")
    );

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/^copy_failed:/);
    // A fixed message: the server's paths never reach the client.
    expect(body.error).not.toContain("/var/lib/vibeaudit");
    expect(body.errors).toEqual({ code: "copy_failed" });
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
  });

  it("rejects selected engines for non-admin single prompt generation", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER" } });

    const res = await POST(
      makeReq({ domain: "SECURITY", engine: "codex_cli" }),
      makeCtx("p1")
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Admin access required" });
    expect(mockResolveAuditBackend).not.toHaveBeenCalled();
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
  });
});

// The generation itself now runs and bills on the resolved engine; the route's
// request and response contract stays as it was.
describe("POST /api/projects/[id]/prompt-configs/generate-one — contract on the openrouter engine", () => {
  beforeEach(() => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });
  });

  it("answers 202 with the same body and hands the resolved engine to the generator", async () => {
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p-or-ok"));

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ domain: "SECURITY", status: "generating" });
    expect(mockGenerateSinglePrompt).toHaveBeenCalledWith(
      "p1",
      "/clones/fs/p1",
      "main",
      "SECURITY",
      { engine: "openrouter", signal: projectSignal }
    );
    await flushBackground();
  });

  it("checks the cap of the managed openrouter key: 402 and nothing starts", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("0.001"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p-or-cap"));

    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("CAP_EXCEEDED");
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
  });

  it("still answers 403 when an ADMIN without super-admin rights picks the openrouter engine", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "ADMIN", isSuperAdmin: false } });

    const res = await POST(
      makeReq({ domain: "SECURITY", engine: "openrouter" }),
      makeCtx("p-or-403")
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Only super-admins can select audit engines" });
    expect(mockResolveAuditBackend).not.toHaveBeenCalled();
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/[id]/prompt-configs/generate-one — GitHub access", () => {
  beforeEach(() => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_app",
      repoPath: "https://github.com/acme/app",
      branch: "main",
    });
  });

  it.each([
    [
      "github_access_lost",
      { code: "github_access_lost", status: 409 },
      409,
      { error: "github_access_lost" },
    ],
    [
      "source_disconnected",
      { code: "source_disconnected", status: 409, reason: "INSTALLATION_NOT_OWNED" },
      409,
      { error: "source_disconnected", reason: "INSTALLATION_NOT_OWNED" },
    ],
    [
      "github_unavailable",
      { code: "github_unavailable", status: 503 },
      503,
      { error: "github_unavailable" },
    ],
  ])("refuses a %s project and generates nothing", async (code, failure, status, body) => {
    mockCheckProjectGithubAccess.mockResolvedValue({ ok: false, failure });
    const projectId = `p-access-${code}`;

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx(projectId));

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    expect(mockCheckProjectGithubAccess).toHaveBeenCalledExactlyOnceWith("p1");
    expect(mockGenerateSinglePrompt).not.toHaveBeenCalled();

    // The refusal frees the slot: the next POST starts once the access is back.
    mockCheckProjectGithubAccess.mockResolvedValue({ ok: true });
    const next = await POST(makeReq({ domain: "SECURITY" }), makeCtx(projectId));
    expect(next.status).toBe(202);
    await flushBackground();
  });
});

/** Let the fire-and-forget generation settle. */
async function flushBackground(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("POST /api/projects/[id]/prompt-configs/generate-one — one generation at a time", () => {
  it("refuses a second POST that arrives while the first one is still preparing the copy", async () => {
    const copy = deferred<string>();
    mockEnsureFsWorkingCopy.mockReturnValueOnce(copy.promise);

    const first = POST(makeReq({ domain: "SECURITY" }), makeCtx("p-double"));
    await flushBackground();
    const second = await POST(makeReq({ domain: "TESTING" }), makeCtx("p-double"));

    expect(second.status).toBe(400);
    expect((await second.json()).error).toMatch(/already in progress/);
    copy.resolve("/clones/fs/p1");
    expect((await first).status).toBe(202);
    expect(mockEnsureFsWorkingCopy).toHaveBeenCalledTimes(1);
    expect(mockGenerateSinglePrompt).toHaveBeenCalledTimes(1);
    await flushBackground();
  });

  it("frees the slot when the request stops early, so the next POST can start", async () => {
    mockProjectFindUnique.mockResolvedValueOnce({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("0.001"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });

    const capped = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p-early"));
    const next = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p-early"));

    expect(capped.status).toBe(402);
    expect(next.status).toBe(202);
    await flushBackground();
  });

  it("frees the slot when the working copy fails", async () => {
    mockEnsureFsWorkingCopy.mockRejectedValueOnce(new FsWorkingCopyError("copy_failed", "boom"));

    const failed = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p-copyfail"));

    expect(failed.status).toBe(400);
    const next = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p-copyfail"));
    expect(next.status).toBe(202);
    await flushBackground();
  });
});

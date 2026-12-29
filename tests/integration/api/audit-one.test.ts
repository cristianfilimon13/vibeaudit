import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Prisma } from "@/generated/prisma";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

// The working copies live under CLONE_BASE_DIR, a temp dir per test.
const envState = vi.hoisted(() => ({ cloneBase: "", domainMatchEnabled: true }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: 10,
    AUDIT_ONE_LOCK_TTL_MS: 900_000,
    AUDIT_DOMAIN_MATCH_ENABLED: envState.domainMatchEnabled,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.17,
    CLONE_BASE_DIR: envState.cloneBase,
  }),
}));

vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(null),
}));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const acquireProject = vi.hoisted(() => vi.fn());
const releaseProject = vi.fn();
vi.mock("@/lib/queue/project-lock", () => ({ acquireProjectLock: acquireProject }));
beforeEach(() => {
  acquireProject.mockImplementation(async () => ({
    held: true,
    db: (await import("@/lib/prisma")).prisma,
    signal: new AbortController().signal,
    release: releaseProject,
  }));
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockReadSetting = vi.hoisted(() => vi.fn());
// The BYOK pre-flight reads the user's stored Anthropic key.
const mockUserFindUnique = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    appSetting: { findUnique: mockReadSetting },
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
    },
    user: {
      findUnique: (...a: unknown[]) => mockUserFindUnique(...a),
    },
    apiUsage: {
      aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
    },
  },
}));

// audit-one enqueues a durable single-domain job instead of calling
// runSingleDomain fire-and-forget in the web process.
const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: mockQueueAdd }),
}));

const mockReleaseLock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockAcquireLock = vi.hoisted(() => vi.fn().mockResolvedValue("tok-1"));
const mockReadLock = vi.hoisted(() => vi.fn());
const mockDismissFailure = vi.hoisted(() => vi.fn().mockResolvedValue(true));

vi.mock("@/lib/audit/audit-one-lock", () => ({
  acquireAuditOneLock: (...a: unknown[]) => mockAcquireLock(...a),
  releaseAuditOneLock: (...a: unknown[]) => mockReleaseLock(...a),
  readAuditOneLock: (...a: unknown[]) => mockReadLock(...a),
  dismissAuditOneFailure: (...a: unknown[]) => mockDismissFailure(...a),
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...a: unknown[]) => mockResolveAuditBackend(...a),
}));

vi.mock("@/lib/audit/launch-gate", { spy: true });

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

vi.mock("@/lib/usage/run-estimate", () => ({
  computeModelEstimate: vi.fn().mockResolvedValue({ usdEstimate: 0.42 }),
}));

import { GET, POST } from "@/app/api/projects/[id]/audit-one/route";
import { gateLaunchSelection, resolveEngineSelection } from "@/lib/audit/launch-gate";
import { computeModelEstimate } from "@/lib/usage/run-estimate";
import { estimateJobCost } from "@/lib/usage/enforce";

const session = { user: { id: "user-1", role: "USER" } };
const adminSession = { user: { id: "user-1", role: "ADMIN", isSuperAdmin: true } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (body: object) =>
  new NextRequest("http://localhost/api/projects/p1/audit-one", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

// Distinguish the two auditRun.findFirst calls: the active-run guard (status IN […])
// vs the latest-COMPLETED lookup (status === "COMPLETED").
function isActiveRunQuery(where: { status?: unknown }): boolean {
  return (
    !!where?.status &&
    typeof where.status === "object" &&
    "in" in (where.status as object)
  );
}

let tmp: string;

beforeEach(async () => {
  vi.clearAllMocks();
  tmp = await mkdtemp(join(tmpdir(), "vibeaudit-audit-one-"));
  envState.cloneBase = join(tmp, "clones");
  envState.domainMatchEnabled = true;
  mockAcquireLock.mockResolvedValue("tok-1");
  mockReadLock.mockResolvedValue({ status: "idle" });
  mockGetAuthSession.mockResolvedValue(session);
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    repoType: "github_pat",
    repoPath: "https://github.com/o/r",
    branch: "main",
  });
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_api",
    backend: "claude_api",
    source: "auto",
  });
  // Default: no active run blocks us, and a COMPLETED run exists to re-score.
  mockAuditRunFindFirst.mockImplementation(async ({ where }) =>
    isActiveRunQuery(where) ? null : { id: "completed-1" }
  );
  mockCheckProjectGithubAccess.mockResolvedValue({ ok: true });
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("POST /api/projects/[id]/audit-one — auth", () => {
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

describe("POST /api/projects/[id]/audit-one — validation", () => {
  it("returns 400 on invalid domain", async () => {
    const res = await POST(makeReq({ domain: "NOT_A_DOMAIN" }), makeCtx("p1"));
    expect(res.status).toBe(400);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("returns 400 on missing domain", async () => {
    const res = await POST(makeReq({}), makeCtx("p1"));
    expect(res.status).toBe(400);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/[id]/audit-one — cap enforcement", () => {
  it.each([
    ["claude_api", true],
    ["claude_api", false],
    ["openrouter", true],
    ["openrouter", false],
  ] as const)("passes the %s estimate to the launch gate with matching enabled=%s", async (engine, enabled) => {
    envState.domainMatchEnabled = enabled;
    mockGetAuthSession.mockResolvedValue(adminSession);
    mockResolveAuditBackend.mockResolvedValue({ engine });
    const openRouterModel = "xiaomi/mimo-v2.5-pro";
    const baseEstimate = engine === "openrouter"
      ? new Prisma.Decimal("0.42")
      : estimateJobCost("AUDIT_SINGLE");

    const res = await POST(makeReq({
      domain: "SECURITY",
      engine,
      ...(engine === "openrouter" && { engineModel: openRouterModel }),
    }), makeCtx("p1"));

    expect(res.status).toBe(202);
    if (engine === "openrouter") {
      expect(computeModelEstimate).toHaveBeenCalledWith({
        engine, model: openRouterModel, domainCount: 1, comparative: false,
      });
    }
    const engineModel = engine === "openrouter" ? openRouterModel : null;
    expect(resolveEngineSelection).toHaveBeenCalledWith(
      expect.objectContaining({ id: "p1" }),
      adminSession,
      { engine, engineModel: engineModel ?? undefined }
    );
    expect(gateLaunchSelection).toHaveBeenCalledWith(
      expect.objectContaining({ id: "p1" }),
      adminSession,
      { engine, engineModel, keySource: "managed" },
      { estimatedCost: baseEstimate.plus(enabled ? "0.17" : "0") }
    );
  });

  it("returns 402 when estimated cost exceeds cap", async () => {
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("0.01"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe("CAP_EXCEEDED");
    expect(mockQueueAdd).not.toHaveBeenCalled();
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

  it("skips cap checks for CLI engines", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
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
    expect(mockProjectFindUnique).not.toHaveBeenCalled();
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/[id]/audit-one — BYOK pre-flight", () => {
  beforeEach(() => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/o/r",
      branch: "main",
      useByok: true,
    });
  });

  it.each([
    ["no saved key", null, 400, "Add your Anthropic API key before running this BYOK project"],
    [
      "a key marked invalid",
      { anthropicApiKeyEncrypted: "enc", anthropicApiKeyStatus: "invalid" },
      403,
      "Your Anthropic API key is marked invalid. Test or replace it in Settings → Integrations.",
    ],
  ])("refuses a BYOK re-audit with %s", async (_case, user, status, error) => {
    mockUserFindUnique.mockResolvedValue(user);

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(status);
    expect((await res.json()).error).toBe(error);
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("starts a BYOK re-audit with a valid key, without the instance cap", async () => {
    mockAuditRunFindFirst.mockImplementation(async ({ where }) => isActiveRunQuery(where)
      ? null
      : { id: "completed-1", engine: "codex_cli", engineModel: "old-model", keySource: "managed" }
    );
    mockUserFindUnique.mockResolvedValue({
      anthropicApiKeyEncrypted: "enc",
      anthropicApiKeyStatus: "valid",
    });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(undefined, { allowMissingApiKey: true });
    const job = mockQueueAdd.mock.calls[0][1];
    expect(job).toMatchObject({ engine: "claude_api", engineModel: null, keySource: "byok" });
    expect(job).not.toHaveProperty("apiKey");
    expect(job).not.toHaveProperty("anthropicApiKeyEncrypted");
  });
});

describe("POST /api/projects/[id]/audit-one — CLI model snapshot", () => {
  it.each([
    ["codex_cli", "codex_cli", "old-model", "old-model"],
    ["codex_cli", "codex_cli", "@default", "@default"],
    ["claude_cli", "claude_cli", "opus[1m]", "opus[1m]"],
    ["claude_cli", "claude_cli", null, "new-model"],
    ["codex_cli", "claude_cli", "old-model", "new-model"],
    ["openrouter", "codex_cli", "x-ai/grok-4.6", "new-model"],
  ])("re-audits %s on %s with the right model (stored %s)", async (original, engine, model, expected) => {
    mockResolveAuditBackend.mockResolvedValue({ engine });
    mockReadSetting.mockResolvedValueOnce({ value: "new-model" });
    mockAuditRunFindFirst.mockImplementation(async ({ where }) => isActiveRunQuery(where)
      ? null
      : { id: "completed-1", status: "COMPLETED", branch: "main", engine: original, engineModel: model }
    );
    const res = await POST(makeReq({ domain: "SECURITY", runId: "completed-1" }), makeCtx("p1"));
    expect(res.status).toBe(202);
    expect(mockQueueAdd.mock.calls[0][1].engineModel).toBe(expected);
  });
});

describe("POST /api/projects/[id]/audit-one — the OpenRouter model", () => {
  beforeEach(() => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });
  });

  it("ignores the model of a user who is not a super-admin on the deploy's openrouter engine", async () => {
    const res = await POST(
      makeReq({ domain: "SECURITY", engineModel: "x-ai/grok-4.6" }),
      makeCtx("p1")
    );

    expect(res.status).toBe(202);
    expect(computeModelEstimate).toHaveBeenCalledWith({
      engine: "openrouter",
      model: undefined,
      domainCount: 1,
      comparative: false,
    });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ engine: "openrouter", engineModel: null }),
      expect.any(Object)
    );
  });

  // For the same engine, a request without
  // a model re-audits on the model the re-scored run stores. The cap must price
  // that model, not the default curated one.
  it("never prices an inherited CLI model on OpenRouter", async () => {
    mockAuditRunFindFirst.mockImplementation(async ({ where }) =>
      isActiveRunQuery(where)
        ? null
        : { id: "completed-1", branch: "main", engine: "claude_cli", engineModel: "opus" }
    );
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));
    expect(res.status).toBe(202);
    expect(computeModelEstimate).toHaveBeenCalledWith({
      engine: "openrouter", model: undefined, domainCount: 1, comparative: false,
    });
  });

  it("prices the model of the latest completed run when the request names none", async () => {
    mockAuditRunFindFirst.mockImplementation(async ({ where }) =>
      isActiveRunQuery(where)
        ? null
        : { id: "completed-1", branch: "main", engine: "openrouter", engineModel: "x-ai/grok-4.6" }
    );

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect(computeModelEstimate).toHaveBeenCalledWith({
      engine: "openrouter",
      model: "x-ai/grok-4.6",
      domainCount: 1,
      comparative: false,
    });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ auditRunId: "completed-1", engineModel: null }),
      expect.any(Object)
    );
  });

  it("prices the model of the run the request names when the request names no model", async () => {
    mockAuditRunFindFirst.mockImplementation(async ({ where }) => {
      if (isActiveRunQuery(where)) return null;
      if (where?.id === "named-1") {
        return { id: "named-1", branch: "main", status: "COMPLETED", engine: "openrouter", engineModel: "x-ai/grok-4.6" };
      }
      return { id: "completed-1", branch: "main", engineModel: null };
    });

    const res = await POST(makeReq({ domain: "SECURITY", runId: "named-1" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect(computeModelEstimate).toHaveBeenCalledWith({
      engine: "openrouter",
      model: "x-ai/grok-4.6",
      domainCount: 1,
      comparative: false,
    });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ auditRunId: "named-1" }),
      expect.any(Object)
    );
  });

  it("refuses a super-admin's model that is not curated, on the deploy's openrouter engine", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);

    const res = await POST(
      makeReq({ domain: "SECURITY", engineModel: "acme/not-curated" }),
      makeCtx("p1")
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("OpenRouter requires a valid curated model.");
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("refuses an explicit openrouter request without a model", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);

    const res = await POST(makeReq({ domain: "SECURITY", engine: "openrouter" }), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("OpenRouter requires a valid curated model.");
    expect(mockResolveAuditBackend).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("puts the curated model a super-admin picks into the job", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);

    const res = await POST(
      makeReq({ domain: "SECURITY", engine: "openrouter", engineModel: "x-ai/grok-4.6" }),
      makeCtx("p1")
    );

    expect(res.status).toBe(202);
    expect(mockQueueAdd).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ engine: "openrouter", engineModel: "x-ai/grok-4.6" }),
      expect.any(Object)
    );
  });
});

describe("POST /api/projects/[id]/audit-one — GitHub access", () => {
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
      { code: "source_disconnected", status: 409, reason: "INSTALLATION_REMOVED" },
      409,
      { error: "source_disconnected", reason: "INSTALLATION_REMOVED" },
    ],
    [
      "github_unavailable",
      { code: "github_unavailable", status: 503 },
      503,
      { error: "github_unavailable" },
    ],
  ])("refuses a %s project and starts no re-audit", async (_code, failure, status, body) => {
    mockCheckProjectGithubAccess.mockResolvedValue({ ok: false, failure });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    expect(mockCheckProjectGithubAccess).toHaveBeenCalledExactlyOnceWith("p1");
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("starts the re-audit once the access is confirmed", async () => {
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect(mockCheckProjectGithubAccess).toHaveBeenCalledExactlyOnceWith("p1");
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
  });
});

// Explain-the-surprise: a git source is re-audited at the last commit of its
// branch, so an uncommitted fix comes back unchanged.
describe("POST /api/projects/[id]/audit-one — the last-commit notice", () => {
  // The job refreshes the working copy from the source before it audits, so
  // the source decides: a git source is audited at its last commit. The copy
  // on disk can be missing (retention) or older than the source.
  async function makeSource(opts: { git: boolean; copy: "none" | "git" | "plain" }) {
    const source = join(tmp, "source");
    await mkdir(opts.git ? join(source, ".git") : source, { recursive: true });
    const copy = join(envState.cloneBase, "fs", "p1");
    if (opts.copy !== "none") {
      await mkdir(opts.copy === "git" ? join(copy, ".git") : copy, { recursive: true });
    }
    return source;
  }

  it.each([
    ["no working copy (retention removed it)", "none"],
    ["a git working copy", "git"],
  ] as const)(
    "returns the notice for a filesystem project with a git source and %s",
    async (_case, copy) => {
      const repoPath = await makeSource({ git: true, copy });
      mockProjectFindFirst.mockResolvedValue({
        id: "p1",
        repoType: "filesystem",
        repoPath,
        branch: "feature",
      });

      const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body.notice).toContain('the last commit on branch "feature"');
      expect(body.notice).toContain("Uncommitted changes are not included");
    }
  );

  it("returns no notice for a plain folder, even when an old copy is a git clone", async () => {
    const repoPath = await makeSource({ git: false, copy: "git" });
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath,
      branch: "main",
    });

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect((await res.json()).notice).toBeUndefined();
  });

  // A managed GitHub clone is a git repository too: the route must not ask.
  it("returns no notice for a GitHub project", async () => {
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect((await res.json()).notice).toBeUndefined();
  });
});

// The domain page of any completed run can start a re-audit. It names its run,
// so an older report on screen never re-scores the newest one.
describe("POST /api/projects/[id]/audit-one — the run on screen", () => {
  type Where = { id?: string; status?: unknown };
  function withRuns(opts: {
    pinned?: { id: string; status: string; branch: string | null } | null;
    latest?: { id: string; branch: string | null };
  }) {
    mockAuditRunFindFirst.mockImplementation(async ({ where }: { where: Where }) => {
      if (isActiveRunQuery(where)) return null;
      if (where.id) return opts.pinned ?? null;
      return opts.latest ?? { id: "completed-1", branch: "main" };
    });
  }

  it("re-audits the named run, not the latest one", async () => {
    withRuns({ pinned: { id: "older-1", status: "COMPLETED", branch: "main" } });

    const res = await POST(makeReq({ domain: "SECURITY", runId: "older-1" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    expect((await res.json()).runId).toBe("older-1");
    expect(mockQueueAdd).toHaveBeenCalledExactlyOnceWith(
      "audit-one-older-1-SECURITY",
      expect.objectContaining({ auditRunId: "older-1", singleDomain: "SECURITY" }),
      expect.objectContaining({ jobId: "audit-one-older-1-SECURITY" })
    );
    // The lock names the run, so only its domain page shows the progress.
    expect(mockAcquireLock).toHaveBeenCalledWith("p1", {
      domain: "SECURITY",
      userId: "user-1",
      runId: "older-1",
    });
  });

  it("looks the run up in this project only: another project's or user's run answers 404", async () => {
    withRuns({ pinned: null });

    const res = await POST(makeReq({ domain: "SECURITY", runId: "foreign" }), makeCtx("p1"));

    expect(res.status).toBe(404);
    const lookup = mockAuditRunFindFirst.mock.calls.find(([arg]) => arg.where.id === "foreign");
    expect(lookup?.[0].where).toMatchObject({ projectId: "p1", deletedAt: null });
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("the run check runs before the cap check (404 beats 402)", async () => {
    withRuns({ pinned: null });
    mockProjectFindUnique.mockResolvedValue({
      createdAt: new Date(),
      monthlyUsdCap: new Prisma.Decimal("0"),
      capOverrideUsd: null,
      capOverrideExpiresAt: null,
    });

    const res = await POST(makeReq({ domain: "SECURITY", runId: "foreign" }), makeCtx("p1"));

    expect(res.status).toBe(404);
  });

  it.each(["FAILED", "CANCELED", "RUNNING", "AWAITING_CHECKLIST_APPROVAL"])(
    "refuses a %s run with 409 and takes no lock",
    async (status) => {
      withRuns({ pinned: { id: "run-x", status, branch: "main" } });

      const res = await POST(makeReq({ domain: "SECURITY", runId: "run-x" }), makeCtx("p1"));

      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/not complete/i);
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(mockQueueAdd).not.toHaveBeenCalled();
    }
  );

  it.each([[""], [7], [null]])("refuses the malformed runId %j with 400", async (runId) => {
    const res = await POST(makeReq({ domain: "SECURITY", runId }), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  describe("the notice names the branch that is read", () => {
    beforeEach(async () => {
      const repoPath = join(tmp, "source");
      await mkdir(join(repoPath, ".git"), { recursive: true });
      mockProjectFindFirst.mockResolvedValue({
        id: "p1",
        repoType: "filesystem",
        repoPath,
        branch: "develop",
      });
    });

    it.each([
      ["the named run", { domain: "SECURITY", runId: "older-1" }],
      ["the latest run", { domain: "SECURITY" }],
    ])("the branch of %s", async (_case, body) => {
      withRuns({
        pinned: { id: "older-1", status: "COMPLETED", branch: "main" },
        latest: { id: "completed-1", branch: "main" },
      });

      const res = await POST(makeReq(body), makeCtx("p1"));

      expect(res.status).toBe(202);
      expect((await res.json()).notice).toContain('the last commit on branch "main"');
    });

    it("the project's branch when an old run stored none", async () => {
      withRuns({ pinned: { id: "older-1", status: "COMPLETED", branch: null } });

      const res = await POST(makeReq({ domain: "SECURITY", runId: "older-1" }), makeCtx("p1"));

      expect((await res.json()).notice).toContain('the last commit on branch "develop"');
    });
  });
});

describe("POST /api/projects/[id]/audit-one — durable enqueue", () => {
  it("enqueues a single-domain job against the latest COMPLETED run and returns 202", async () => {
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body).toEqual({
      runId: "completed-1",
      domain: "SECURITY",
      status: "auditing",
    });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      expect.stringContaining("audit-one-completed-1-SECURITY"),
      expect.objectContaining({
        auditRunId: "completed-1",
        singleDomain: "SECURITY",
        engine: "claude_api",
        auditOneLockToken: "tok-1",
        auditOneUserId: "user-1",
      }),
      expect.objectContaining({
        jobId: "audit-one-completed-1-SECURITY",
        removeOnComplete: true,
        removeOnFail: true,
      })
    );
  });

  // The report a re-audit changes by default is the one behind the project's grade.
  it("takes the latest COMPLETED run on the main branch", async () => {
    await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    const fallback = mockAuditRunFindFirst.mock.calls
      .map(([args]) => args)
      .find(({ where }) => !isActiveRunQuery(where));
    expect(fallback).toMatchObject({
      where: { projectId: "p1", deletedAt: null, status: "COMPLETED", offMain: false },
      orderBy: { completedAt: "desc" },
    });
  });

  it("passes the admin-selected engine into the job payload", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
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
    expect(mockQueueAdd).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ engine: "codex_cli", singleDomain: "SECURITY" }),
      expect.any(Object)
    );
  });

  it("ignores engine overrides from non-super-admins, deferring to the configured backend", async () => {
    const res = await POST(
      makeReq({ domain: "SECURITY", engine: "codex_cli" }),
      makeCtx("p1")
    );

    expect(res.status).toBe(202);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(undefined, {
      allowMissingApiKey: false,
    });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ engine: "claude_api" }),
      expect.any(Object)
    );
  });

  it("returns 409 and releases the lock when the lock is already held", async () => {
    mockAcquireLock.mockResolvedValue(null);

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(409);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("refuses a busy checkout before reserving a re-audit", async () => {
    acquireProject.mockResolvedValueOnce({ held: false, release: releaseProject });
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "audit_in_progress" });
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("checks the entire run slot before reserving a re-audit", async () => {
    mockAuditRunFindFirst.mockImplementation(async ({ where }) => {
      if (isActiveRunQuery(where)) {
        expect(acquireProject).toHaveBeenCalledWith("p1");
        expect(releaseProject).not.toHaveBeenCalled();
        return where.status.in.includes("AWAITING_CHECKLIST_APPROVAL") ? { id: "pending" } : null;
      }
      return { id: "completed-1" };
    });
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));
    expect(res.status).toBe(409);
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(releaseProject).toHaveBeenCalledOnce();
  });

  it("reserves the actual target under the project lock, then releases before enqueue", async () => {
    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));
    expect(res.status).toBe(202);
    expect(mockAcquireLock).toHaveBeenCalledWith("p1", expect.objectContaining({ runId: "completed-1" }));
    expect(acquireProject).toHaveBeenCalledBefore(mockAcquireLock);
    expect(mockAcquireLock).toHaveBeenCalledBefore(releaseProject);
    expect(releaseProject).toHaveBeenCalledBefore(mockQueueAdd);
  });

  // The target run is resolved before the cost gate (the estimate prices its
  // model), so a project with nothing to re-score is refused before the lock.
  it("returns 409 without taking the lock when there is no COMPLETED run to re-score", async () => {
    mockAuditRunFindFirst.mockImplementation(async ({ where }) =>
      isActiveRunQuery(where) ? null : null
    );

    const res = await POST(makeReq({ domain: "SECURITY" }), makeCtx("p1"));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/full audit/i);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockReleaseLock).not.toHaveBeenCalled();
  });

  it("returns 400 when selected engine configuration is invalid", async () => {
    mockGetAuthSession.mockResolvedValue(adminSession);
    mockResolveAuditBackend.mockRejectedValue(
      new Error("Claude API engine selected but ANTHROPIC_API_KEY is missing.")
    );

    const res = await POST(
      makeReq({ domain: "SECURITY", engine: "claude_api" }),
      makeCtx("p1")
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("ANTHROPIC_API_KEY is missing");
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });
});

// The domain page polls this GET and shows the re-audit's steps and timer.
describe("GET /api/projects/[id]/audit-one — progress", () => {
  const getReq = () => new NextRequest("http://localhost/api/projects/p1/audit-one");

  it("returns the phase and its elapsed time while the re-audit runs", async () => {
    mockReadLock.mockResolvedValue({
      status: "auditing",
      domain: "SECURITY",
      runId: "run-1",
      startedAt: 1_764_432_000_123,
      elapsed: 134,
      phase: "auditing",
      phaseElapsed: 90,
    });

    const res = await GET(getReq(), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "auditing",
      domain: "SECURITY",
      runId: "run-1",
      startedAt: 1_764_432_000_123,
      elapsed: 134,
      phase: "auditing",
      phaseElapsed: 90,
    });
  });

  it("returns no phase for a job that waits in the queue", async () => {
    mockReadLock.mockResolvedValue({
      status: "auditing",
      domain: "SECURITY",
      startedAt: 1_764_432_000_123,
      elapsed: 4,
      phase: null,
      phaseElapsed: null,
    });

    const body = await (await GET(getReq(), makeCtx("p1"))).json();

    expect(body).toMatchObject({ status: "auditing", phase: null, phaseElapsed: null });
  });
});

// A failed re-audit stays reported until the user dismisses it or the next
// re-audit replaces it. The poll only reads it.
describe("GET /api/projects/[id]/audit-one — failure", () => {
  const getReq = () => new NextRequest("http://localhost/api/projects/p1/audit-one");
  const failed = {
    status: "failed",
    domain: "ACCESSIBILITY",
    error: "Claude CLI reported an error: Autocompact is thrashing",
    runId: "run-1",
    startedAt: 1_764_432_000_000,
    failedAt: 1_764_432_390_000,
  };

  it("reports the failure with its run and times on every read, and leaves the lock alone", async () => {
    mockReadLock.mockResolvedValue(failed);

    const first = await (await GET(getReq(), makeCtx("p1"))).json();
    const second = await (await GET(getReq(), makeCtx("p1"))).json();

    expect(first).toEqual(failed);
    expect(second).toEqual(failed);
    expect(mockDismissFailure).not.toHaveBeenCalled();
    expect(mockReleaseLock).not.toHaveBeenCalled();
  });
});

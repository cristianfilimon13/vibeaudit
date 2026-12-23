import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";
import {
  adapterUniqueViolationMeta,
  foreignKnownRequestError,
} from "../../fixtures/prisma-errors";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const envState = vi.hoisted(() => ({
  DEFAULT_PROJECT_CAP_USD: 10 as number | undefined,
  AUDIT_AUTO_START_ENABLED: true,
  AUDIT_GRAPH_INDEXING_ENABLED: false,
  // Required by estimateRunOverheadCost, which the auto-start cap pre-flight
  // calls to mirror the manual-run estimate formula.
  AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
  AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    DEFAULT_PROJECT_CAP_USD: envState.DEFAULT_PROJECT_CAP_USD,
    AUDIT_AUTO_START_ENABLED: envState.AUDIT_AUTO_START_ENABLED,
    AUDIT_GRAPH_INDEXING_ENABLED: envState.AUDIT_GRAPH_INDEXING_ENABLED,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD:
      envState.AUDIT_REFINEMENT_REVIEWER_BUDGET_USD,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: envState.AUDIT_RECONCILE_MATCH_BUDGET_USD,
  }),
}));

// The filesystem gate is exercised in projects-filesystem-gate.test.ts.
// Here we stub it to echo the path so the unrelated cap/BYOK/engine cases can
// keep using filesystem projects without configuring the allow-list root.
vi.mock("@/lib/audit/tools/path-guard", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/audit/tools/path-guard")>();
  return {
    ...original,
    assertFilesystemRepoAllowed: vi.fn(async (repoPath: string) => repoPath),
  };
});

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

// The create limit has its own test (projects-create-rate-limit.test.ts).
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(null),
}));

const mockProjectCreate = vi.hoisted(() => vi.fn());
const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindMany = vi.hoisted(() => vi.fn());
const mockProjectCount = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindMany = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockPromptConfigFindMany = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      create: (...a: unknown[]) => mockProjectCreate(...a),
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findMany: (...a: unknown[]) => mockProjectFindMany(...a),
      count: (...a: unknown[]) => mockProjectCount(...a),
      update: (...a: unknown[]) => mockProjectUpdate(...a),
      updateMany: (...a: unknown[]) => mockProjectUpdate(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
      findMany: (...a: unknown[]) => mockAuditRunFindMany(...a),
      create: (...a: unknown[]) => mockAuditRunCreate(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
    },
    projectPromptConfig: {
      findMany: (...a: unknown[]) => mockPromptConfigFindMany(...a),
    },
    finding: {
      groupBy: (...a: unknown[]) => mockFindingGroupBy(...a),
    },
    user: {
      findUnique: (...a: unknown[]) => mockUserFindUnique(...a),
    },
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));

const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...a: unknown[]) => mockResolveAuditBackend(...a),
}));

// The auto-start cap pre-flight sources its domain count from
// getActiveDomainCount() (live AuditPrompt.active count) instead of the fixed
// DEFAULT_AUDIT_DOMAIN_COUNT. 16 keeps every pre-existing cost assertion in
// this file numerically unchanged — the mocked prisma client here has no
// auditPrompt model to answer a real count() against.
vi.mock("@/lib/audit/active-domains", () => ({
  getActiveDomains: vi.fn().mockResolvedValue([]),
  getActiveDomainCount: vi.fn().mockResolvedValue(16),
}));

// The OpenRouter estimate reads live pricing over the network; a fixed $3 base
// keeps the OpenRouter cap cases offline and deterministic.
const mockComputeOpenRouterCost = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost: (...a: unknown[]) => mockComputeOpenRouterCost(...a),
}));

// The auto-start enqueue-failure rollback routes through
// transitionRun, not a bare prisma.auditRun.update. Mock it to assert the rollback.
const mockTransitionRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/run-transitions", () => ({
  transitionRun: (...a: unknown[]) => mockTransitionRun(...a),
  updateAuditRunIfActive: vi.fn(),
  updateAuditRunCanonicalFields: vi.fn(),
}));

const mockDecryptToken = vi.hoisted(() => vi.fn());

vi.mock("@/lib/crypto/token-encryption", () => ({
  decryptToken: (...a: unknown[]) => mockDecryptToken(...a),
}));

const mockListRemoteBranches = vi.hoisted(() => vi.fn());
const mockReposGet = vi.hoisted(() => vi.fn());
const mockHasAnthropicApiKey = vi.hoisted(() => vi.fn());
const mockCheckByokKeyPreflight = vi.hoisted(() => vi.fn());

vi.mock("@/lib/github/repo-manager", () => ({
  listRemoteBranches: (...a: unknown[]) => mockListRemoteBranches(...a),
}));

vi.mock("@/lib/github/client", () => ({
  createUserOctokit: () => ({
    repos: {
      get: (...args: unknown[]) => mockReposGet(...args),
    },
  }),
}));

vi.mock("@/lib/audit/anthropic-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/anthropic-key")>()),
  hasAnthropicApiKey: (...a: unknown[]) => mockHasAnthropicApiKey(...a),
  checkByokKeyPreflight: (...a: unknown[]) => mockCheckByokKeyPreflight(...a),
}));

let projectLocked = false;
let projectLockBusy = false;
let transactionCommitted = false;
let transactionCommitErrors: Error[] = [];
let ownerHeldAtCommit = false;
let afterTransactionCommit: (() => void) | null = null;
const mockReleaseOwner = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/project-lock", () => ({
  acquireProjectLock: async () => {
    if (projectLockBusy) {
      return { held: false, signal: new AbortController().signal, release: mockReleaseOwner };
    }
    projectLocked = true;
    return {
      held: true, db: (await import("@/lib/prisma")).prisma,
      signal: new AbortController().signal,
      release: async () => { projectLocked = false; mockReleaseOwner(); },
    };
  },
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockGraphIndexQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockPromptGenQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));

vi.mock("@/lib/queue/repo-clone-queue", async () => {
  const { enqueueProjectJob } = await import("@/lib/queue/signing");
  return {
    getRepoCloneQueue: () => ({ add: mockQueueAdd }),
    enqueueManualClone: (projectId: string) => enqueueProjectJob(
      { name: "repo-clone", add: mockQueueAdd }, "clone", { projectId },
      { deduplication: { id: `manual-clone:${projectId}` } },
    ),
  };
});

vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: mockGraphIndexQueueAdd }),
}));

vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: mockPromptGenQueueAdd }),
}));

import { POST } from "@/app/api/projects/route";
import { PATCH } from "@/app/api/projects/[id]/route";

const session = { user: { id: "user-1" } };
const makeReq = (body: object) =>
  new NextRequest("http://localhost/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  projectLocked = false;
  projectLockBusy = false;
  transactionCommitted = false;
  transactionCommitErrors = [];
  ownerHeldAtCommit = false;
  afterTransactionCommit = null;
  mockQueueAdd.mockReset().mockResolvedValue({});
  mockProjectFindFirst.mockImplementation(async ({ where }) =>
    where.id ? await mockProjectCreate.mock.results.at(-1)?.value : null
  );
  envState.DEFAULT_PROJECT_CAP_USD = 10;
  envState.AUDIT_AUTO_START_ENABLED = true;
  mockGetAuthSession.mockResolvedValue(session);
  mockDecryptToken.mockReturnValue("ghp_decrypted");
  mockHasAnthropicApiKey.mockResolvedValue(true);
  mockCheckByokKeyPreflight.mockResolvedValue({ ok: true });
  mockReposGet.mockResolvedValue({ data: { size: 500_000 } });
  mockProjectCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "new-proj-1",
    ...data,
  }));
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "new-run-1",
    ...data,
  }));
  mockAuditRunUpdate.mockResolvedValue({});
  mockProjectUpdate.mockResolvedValue({});
  mockComputeOpenRouterCost.mockResolvedValue(new Prisma.Decimal(3));
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_sdk",
    backend: "claude_sdk",
    source: "environment",
  });
  // No existing rows → slug helpers produce the bare base slug.
  mockProjectFindMany.mockResolvedValue([]);
  mockAuditRunFindMany.mockResolvedValue([]);
  // Default $transaction: run the callback with a tx that proxies to the same mocks.
  mockTransaction.mockImplementation(async (fnOrOps: unknown) => {
    if (typeof fnOrOps === "function") {
      const tx = {
        project: { create: mockProjectCreate, findMany: mockProjectFindMany },
        auditRun: {
          create: mockAuditRunCreate,
          update: mockAuditRunUpdate,
          findMany: mockAuditRunFindMany,
        },
        // allocateRunNumber (auto-start path) runs an atomic UPDATE via $queryRaw.
        $queryRaw: async () => [{ runNumber: 1 }],
      };
      const result = await fnOrOps(tx);
      const commitError = transactionCommitErrors.shift();
      if (commitError) throw commitError;
      ownerHeldAtCommit = projectLocked;
      transactionCommitted = true;
      afterTransactionCommit?.();
      return result;
    }
    return fnOrOps;
  });
});

describe("POST /api/projects — filesystem", () => {
  // The first audit builds the project's working copy in CLONE, so
  // the auto-start run starts at PREPARING_CLONE on the repo-clone queue.
  it("creates with repoStatus=READY and starts the auto-start run at PREPARING_CLONE", async () => {
    const res = await POST(
      makeReq({
        name: "FS Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.repoStatus).toBe("READY");
    expect(mockListRemoteBranches).not.toHaveBeenCalled();
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PREPARING_CLONE" }),
      })
    );
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({ projectId: "new-proj-1", auditRunId: "new-run-1" })
    );
    expect(mockGraphIndexQueueAdd).not.toHaveBeenCalled();
    expect(mockPromptGenQueueAdd).not.toHaveBeenCalled();
  });

  it("enqueues nothing when auto-start is off (the copy is built by the first run)", async () => {
    const res = await POST(
      makeReq({
        name: "FS Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
        autoStartFirstAudit: false,
      })
    );
    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects — default cap", () => {
  it("creates the project with no 30-day cap when DEFAULT_PROJECT_CAP_USD is unset", async () => {
    envState.DEFAULT_PROJECT_CAP_USD = undefined;
    // The default mock resolves claude_sdk on the instance key: an API engine
    // that the cap would cover, so the auto-start pre-flight has nothing to check.
    const res = await POST(
      makeReq({
        name: "Uncapped Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );

    expect(res.status).toBe(201);
    const createCall = mockProjectCreate.mock.calls[0][0];
    expect(createCall.data.monthlyUsdCap).toBeNull();
    expect(mockAuditRunCreate).toHaveBeenCalled();
  });

  it("uses the cap the request sets when DEFAULT_PROJECT_CAP_USD is unset", async () => {
    envState.DEFAULT_PROJECT_CAP_USD = undefined;
    await POST(
      makeReq({
        name: "Own Cap Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
        monthlyUsdCap: 25,
      })
    );

    const createCall = mockProjectCreate.mock.calls[0][0];
    expect(createCall.data.monthlyUsdCap.toString()).toBe("25");
  });

  it("applies DEFAULT_PROJECT_CAP_USD from env to monthlyUsdCap when the operator sets it", async () => {
    await POST(
      makeReq({
        name: "Capped Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );
    const createCall = mockProjectCreate.mock.calls[0][0];
    expect(createCall.data.monthlyUsdCap).toBeDefined();
    expect(createCall.data.monthlyUsdCap.toString()).toBe("10");
    expect(createCall.data.autoStartFirstAudit).toBe(true);
  });

  it("applies cap also for github projects", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockResolvedValue(["main"]);
    await POST(
      makeReq({
        name: "GH Capped",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
      })
    );
    const createCall = mockProjectCreate.mock.calls[0][0];
    expect(createCall.data.monthlyUsdCap.toString()).toBe("10");
  });
});

describe("POST /api/projects — slug generation", () => {
  it("derives the project slug from the name", async () => {
    await POST(
      makeReq({
        name: "My Cool App",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );
    const createCall = mockProjectCreate.mock.calls[0][0];
    expect(createCall.data.slug).toBe("my-cool-app");
  });

  it("appends -2 when the slug already exists for the user", async () => {
    mockProjectFindMany.mockResolvedValueOnce([{ slug: "my-cool-app" }]);
    await POST(
      makeReq({
        name: "My Cool App",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );
    const createCall = mockProjectCreate.mock.calls[0][0];
    expect(createCall.data.slug).toBe("my-cool-app-2");
  });

  it("gives the auto-start run a frozen UTC date slug", async () => {
    await POST(
      makeReq({
        name: "Slugged Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );
    expect(mockAuditRunCreate).toHaveBeenCalled();
    const runCreate = mockAuditRunCreate.mock.calls[0][0];
    expect(runCreate.data.slug).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

// A live project already holds the name: the partial index
// projects_live_user_name_key refuses the create with P2002. Under
// @prisma/adapter-pg the columns sit in the adapter cause, not in meta.target,
// and in `next dev` the error can come from another Prisma runtime copy.
describe("POST /api/projects — name already taken", () => {
  const nameMeta = adapterUniqueViolationMeta("Project", "projects_live_user_name_key", [
    '"userId"',
    "name",
  ]);
  const body = {
    name: "vibeaudit-oss",
    repoType: "filesystem",
    repoPath: "/Users/me/repo",
    branch: "main",
  };

  it("answers 400 with the name message (driver-adapter shape)", async () => {
    mockProjectCreate.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "7",
        meta: nameMeta,
      })
    );

    const res = await POST(makeReq(body));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "A project with this name already exists" });
  });

  it("answers 400, not 500, when the error comes from another Prisma runtime copy", async () => {
    mockProjectCreate.mockRejectedValueOnce(foreignKnownRequestError("P2002", nameMeta));

    const res = await POST(makeReq(body));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "A project with this name already exists" });
  });
});

describe("POST /api/projects — CLI engine bypasses cap pre-flight", () => {
  it("skips cap pre-flight when resolved engine is claude_cli (tiny cap → still 201)", async () => {
    envState.DEFAULT_PROJECT_CAP_USD = 0.01;
    mockResolveAuditBackend.mockResolvedValueOnce({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "environment",
    });

    const res = await POST(
      makeReq({
        name: "CLI Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );

    expect(res.status).toBe(201);
    expect(mockProjectCreate).toHaveBeenCalled();
    expect(mockAuditRunCreate).toHaveBeenCalled();
  });

  it("skips cap pre-flight when resolved engine is codex_cli (tiny cap → still 201)", async () => {
    envState.DEFAULT_PROJECT_CAP_USD = 0.01;
    mockResolveAuditBackend.mockResolvedValueOnce({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "environment",
    });

    const res = await POST(
      makeReq({
        name: "Codex Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );

    expect(res.status).toBe(201);
    expect(mockProjectCreate).toHaveBeenCalled();
  });

  it("regression guard: claude_sdk with tiny cap still returns 402 (cap enforced for billable engines)", async () => {
    envState.DEFAULT_PROJECT_CAP_USD = 0.01;
    // default mock already returns claude_sdk

    const res = await POST(
      makeReq({
        name: "SDK Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );

    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe("CAP_EXCEEDED");
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("regression guard: claude_api with tiny cap still returns 402", async () => {
    envState.DEFAULT_PROJECT_CAP_USD = 0.01;
    mockResolveAuditBackend.mockResolvedValueOnce({
      engine: "claude_api",
      backend: "claude_api",
      source: "environment",
    });

    const res = await POST(
      makeReq({
        name: "API Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );

    expect(res.status).toBe(402);
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  // The auto-start pre-flight must include run overhead, matching the
  // manual-run formula. With a cap that sits between the base full-run estimate
  // ($4.32 at 16 domains) and base + reviewer overhead ($4.82), the base-only
  // estimate used to pass — now it must be rejected.
  it("regression guard: cap between base and base+overhead now returns 402 (auto-start includes overhead)", async () => {
    // base AUDIT_FULL (16 domains) = $4.32; + reviewer overhead $0.50 = $4.82.
    envState.DEFAULT_PROJECT_CAP_USD = 4.5;
    // default mock returns claude_sdk (billable)

    const res = await POST(
      makeReq({
        name: "Overhead Project",
        repoType: "filesystem",
        repoPath: "/Users/me/repo",
        branch: "main",
      })
    );

    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe("CAP_EXCEEDED");
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects — github", () => {
  it("returns 400 when user has no PAT", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: null });
    const res = await POST(
      makeReq({
        name: "GH Project",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
      })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/No GitHub token/);
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("returns 400 when listRemoteBranches fails (no DB row)", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockRejectedValue(
      new Error("fatal: repository not found")
    );
    const res = await POST(
      makeReq({
        name: "GH Project",
        repoType: "github_pat",
        repoPath: "https://github.com/me/missing.git",
        branch: "main",
      })
    );
    expect(res.status).toBe(400);
    expect(mockProjectCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("creates with repoStatus=PENDING and enqueues clone job (auto-start: clone job includes auditRunId)", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockResolvedValue(["main", "develop"]);
    const res = await POST(
      makeReq({
        name: "GH Project",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
      })
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.repoStatus).toBe("PENDING");
    expect(body.repoType).toBe("github_pat");
    expect(body.runId).toBe("new-run-1");
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({
        projectId: "new-proj-1",
        auditRunId: "new-run-1",
        __sig: expect.any(String),
      })
    );
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PREPARING_CLONE" }),
      })
    );
  });

  it("returns duplicate warning without creating a project", async () => {
    mockProjectFindFirst.mockResolvedValueOnce({ id: "existing-1", name: "Existing" });

    const res = await POST(
      makeReq({
        name: "GH Project",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      warning: "duplicate_repo",
      existingProjectId: "existing-1",
      existingName: "Existing",
    });
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("allows duplicate create when confirmDuplicate is true", async () => {
    mockProjectFindFirst.mockResolvedValueOnce({ id: "existing-1", name: "Existing" });
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockResolvedValue(["main"]);

    const res = await POST(
      makeReq({
        name: "GH Project",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
        confirmDuplicate: true,
      })
    );

    expect(res.status).toBe(201);
    expect(mockProjectCreate).toHaveBeenCalled();
  });

  it("rejects oversized repositories via Zod validation", async () => {
    const res = await POST(
      makeReq({
        name: "Huge",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
        sizeKb: 3_000_000,
      })
    );

    expect(res.status).toBe(400);
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("rejects oversized repositories via Octokit fallback when size is missing", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockResolvedValue(["main"]);
    mockReposGet.mockResolvedValueOnce({ data: { size: 2_500_001 } });

    const res = await POST(
      makeReq({
        name: "GH Project",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
      })
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Repository exceeds 2 GB limit");
  });

  it("respects the env override and forces autoStartFirstAudit false", async () => {
    envState.AUDIT_AUTO_START_ENABLED = false;
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockResolvedValue(["main"]);

    const res = await POST(
      makeReq({
        name: "GH Project",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
        autoStartFirstAudit: true,
      })
    );

    expect(res.status).toBe(201);
    const createCall = mockProjectCreate.mock.calls[0][0];
    expect(createCall.data.autoStartFirstAudit).toBe(false);
  });

  it("rejects non-github URLs via Zod", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    const res = await POST(
      makeReq({
        name: "Bad URL",
        repoType: "github_pat",
        repoPath: "https://gitlab.com/me/repo.git",
        branch: "main",
      })
    );
    expect(res.status).toBe(400);
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("rejects oversized repos even when the client lies about sizeKb", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockResolvedValue(["main"]);
    // Client claims 100 KB, GitHub says 3 GB.
    mockReposGet.mockResolvedValueOnce({ data: { size: 3_000_000 } });

    const res = await POST(
      makeReq({
        name: "Sneaky",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
        sizeKb: 100,
      })
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Repository exceeds 2 GB limit");
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("marks the AuditRun FAILED (failedPhase=CLONE) if enqueueing the auto-start clone job throws", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockResolvedValue(["main"]);
    mockQueueAdd.mockRejectedValueOnce(new Error("redis down /srv/queue sk-test1234567890abcdef"));

    const res = await POST(
      makeReq({
        name: "GH Project",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
      })
    );

    expect(res.status).toBe(500);
    // The rollback goes through transitionRun(runId, "FAILED", ctx, data)
    expect(mockTransitionRun).toHaveBeenCalledWith(
      "new-run-1",
      "FAILED",
      expect.objectContaining({ worker: "ProjectsRoute" }),
      expect.objectContaining({
        failedPhase: "CLONE",
        errorMessage: "Audit launch failed. The details are in the server log (run new-run-1).",
      })
    );
  });

  it("stores only a public clone failure when enqueue fails without auto-start", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockResolvedValue(["main"]);
    mockQueueAdd.mockRejectedValueOnce(new Error("redis down /srv/queue sk-test1234567890abcdef"));

    const res = await POST(makeReq({
      name: "GH Project",
      repoType: "github_pat",
      repoPath: "https://github.com/me/repo.git",
      branch: "main",
      autoStartFirstAudit: false,
    }));

    expect(res.status).toBe(500);
    expect(mockProjectUpdate).toHaveBeenCalledWith({
      where: {
        id: "new-proj-1", userId: "user-1", deletedAt: null, repoStatus: "PENDING",
        repoType: "github_pat", repoPath: "https://github.com/me/repo.git",
        installationId: null, githubRepoId: null, disconnectedAt: null, repoCloneError: null,
      },
      data: {
        repoStatus: "FAILED",
        repoCloneError: "Repository clone failed. The details are in the server log (project new-proj-1).",
      },
    });
  });

  it.each([
    { field: "description", stage: "before" },
    { field: "description", stage: "during" },
    { field: "branch", stage: "before" },
    { field: "branch", stage: "during" },
  ])("records an initial enqueue failure after a $field edit $stage enqueue", async ({ field, stage }) => {
    let stored: Record<string, unknown> = {};
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockProjectCreate.mockImplementationOnce(async ({ data }) => {
      stored = { id: "new-proj-1", ...data, repoCloneError: null, updatedAt: new Date(1) };
      return { ...stored };
    });
    const editSettings = () => {
      stored[field] = "new value";
      stored.updatedAt = new Date(2);
    };
    if (stage === "before") afterTransactionCommit = editSettings;
    mockProjectFindFirst.mockImplementation(async ({ where }) => {
      if (!where.id) return null;
      return Object.entries(where).every(([key, value]) =>
        value === undefined || stored[key] === value || (value === null && stored[key] == null)
      ) ? stored : null;
    });
    mockQueueAdd.mockImplementationOnce(async () => {
      if (stage === "during") editSettings();
      throw new Error("offline");
    });
    mockProjectUpdate.mockImplementationOnce(async ({ where, data }) => {
      const matches = Object.entries(where).every(([key, value]) =>
        value === undefined || stored[key] === value || (value === null && stored[key] == null)
      );
      if (matches) Object.assign(stored, data);
      return { count: matches ? 1 : 0 };
    });

    const response = await POST(makeReq({
      name: "GH Project", repoType: "github_pat", repoPath: "https://github.com/me/repo.git",
      branch: "main", autoStartFirstAudit: false,
    }));

    expect(response.status).toBe(500);
    expect(stored.repoStatus).toBe("FAILED");
    expect(stored[field]).toBe("new value");
  });

  it.each([
    { change: { deletedAt: new Date(2) }, label: "deleted" },
    { change: { repoPath: "https://github.com/me/replacement.git" }, label: "replaced source" },
    { change: { repoStatus: "READY" }, label: "newer ready state" },
  ])("preserves $label when the initial enqueue fails", async ({ change }) => {
    let stored: Record<string, unknown> = {};
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockProjectCreate.mockImplementationOnce(async ({ data }) => {
      stored = { id: "new-proj-1", ...data, repoCloneError: null, updatedAt: new Date(1) };
      return { ...stored };
    });
    mockQueueAdd.mockImplementationOnce(async () => {
      Object.assign(stored, change, { updatedAt: new Date(2) });
      throw new Error("offline");
    });
    mockProjectUpdate.mockImplementationOnce(async ({ where, data }) => {
      const matches = Object.entries(where).every(([key, value]) =>
        value === undefined || stored[key] === value || (value === null && stored[key] == null)
      );
      if (matches) Object.assign(stored, data);
      return { count: matches ? 1 : 0 };
    });

    const response = await POST(makeReq({
      name: "GH Project", repoType: "github_pat", repoPath: "https://github.com/me/repo.git",
      branch: "main", autoStartFirstAudit: false,
    }));

    expect(response.status).toBe(500);
    expect(stored.repoStatus).toBe(change.repoStatus ?? "PENDING");
    expect(stored).toMatchObject(change);
  });

  it("holds checkout ownership while the initial clone is enqueued", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    let heldDuringEnqueue = false;
    mockQueueAdd.mockImplementationOnce(async () => {
      heldDuringEnqueue = projectLocked;
      return {};
    });

    const response = await POST(makeReq({
      name: "GH Project", repoType: "github_pat", repoPath: "https://github.com/me/repo.git",
      branch: "main", autoStartFirstAudit: false,
    }));

    expect(response.status).toBe(201);
    expect(heldDuringEnqueue).toBe(true);
    expect(ownerHeldAtCommit).toBe(true);
    expect(mockReleaseOwner).toHaveBeenCalledOnce();
    expect(projectLocked).toBe(false);
  });

  it("aborts the insert when the new project cannot obtain checkout ownership", async () => {
    projectLockBusy = true;
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });

    const response = await POST(makeReq({
      name: "GH Project", repoType: "github_pat", repoPath: "https://github.com/me/repo.git",
      branch: "main", autoStartFirstAudit: false,
    }));

    expect(response.status).toBe(500);
    expect(transactionCommitted).toBe(false);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockReleaseOwner).toHaveBeenCalledOnce();
  });

  it("releases initial clone ownership when the create transaction fails to commit", async () => {
    transactionCommitErrors = [new Error("commit failed")];
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });

    const response = await POST(makeReq({
      name: "GH Project", repoType: "github_pat", repoPath: "https://github.com/me/repo.git",
      branch: "main", autoStartFirstAudit: false,
    }));

    expect(response.status).toBe(500);
    expect(transactionCommitted).toBe(false);
    expect(projectLocked).toBe(false);
    expect(mockReleaseOwner).toHaveBeenCalledOnce();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("releases each failed slug attempt before reserving the next initial clone", async () => {
    transactionCommitErrors = [foreignKnownRequestError("P2002", { target: ["slug"] })];
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });

    const response = await POST(makeReq({
      name: "GH Project", repoType: "github_pat", repoPath: "https://github.com/me/repo.git",
      branch: "main", autoStartFirstAudit: false,
    }));

    expect(response.status).toBe(201);
    expect(mockProjectCreate).toHaveBeenCalledTimes(2);
    expect(ownerHeldAtCommit).toBe(true);
    expect(projectLocked).toBe(false);
    expect(mockReleaseOwner).toHaveBeenCalledTimes(2);
    expect(mockQueueAdd).toHaveBeenCalledOnce();
  });

  it("when auto-start is disabled (autoStartFirstAudit:false): enqueues clone without auditRunId and no AuditRun is created", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
    mockListRemoteBranches.mockResolvedValue(["main"]);
    const res = await POST(
      makeReq({
        name: "GH Project",
        repoType: "github_pat",
        repoPath: "https://github.com/me/repo.git",
        branch: "main",
        autoStartFirstAudit: false,
      })
    );

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.runId).toBeNull();
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({
        projectId: "new-proj-1",
        __sig: expect.any(String),
      }),
      { deduplication: { id: "manual-clone:new-proj-1" } }
    );
  });
});

describe("POST /api/projects — BYOK gate", () => {
  beforeEach(() => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: null });
  });

  it("rejects useByok=true when the user has no Anthropic API key", async () => {
    mockHasAnthropicApiKey.mockResolvedValueOnce(false);

    const res = await POST(
      makeReq({
        name: "BYOK FS",
        repoType: "filesystem",
        repoPath: "/local/repo",
        branch: "main",
        useByok: true,
      })
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Anthropic API key/);
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("creates a BYOK project when the user has a key — no plan check", async () => {
    const res = await POST(
      makeReq({
        name: "BYOK FS",
        repoType: "filesystem",
        repoPath: "/local/repo",
        branch: "main",
        useByok: true,
      })
    );

    expect(res.status).toBe(201);
    const createCall = mockProjectCreate.mock.calls[0][0];
    expect(createCall.data.useByok).toBe(true);
  });

  it("creates a managed project when useByok is false / omitted", async () => {
    const res = await POST(
      makeReq({
        name: "Managed FS",
        repoType: "filesystem",
        repoPath: "/local/repo",
        branch: "main",
      })
    );

    expect(res.status).toBe(201);
    expect(mockProjectCreate.mock.calls[0][0].data.useByok).toBe(false);
  });

  // The auto-start run is a launch: the stored status of the key counts, not
  // only its presence.
  it.each([
    ["missing", 400, "Add your Anthropic API key before enabling BYOK"],
    [
      "invalid",
      403,
      "Your Anthropic API key is marked invalid. Test or replace it in Settings → Integrations.",
    ],
  ] as const)(
    "refuses a BYOK auto-start when the key is %s, and creates nothing",
    async (reason, status, error) => {
      mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason });

      const res = await POST(
        makeReq({
          name: "BYOK FS",
          repoType: "filesystem",
          repoPath: "/local/repo",
          branch: "main",
          useByok: true,
        })
      );

      expect(res.status).toBe(status);
      expect((await res.json()).error).toBe(error);
      expect(mockCheckByokKeyPreflight).toHaveBeenCalledExactlyOnceWith("user-1");
      expect(mockProjectCreate).not.toHaveBeenCalled();
    }
  );

  it("runs no BYOK pre-flight when the auto-start engine is a CLI", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "environment",
    });
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "invalid" });

    const res = await POST(
      makeReq({
        name: "CLI BYOK",
        repoType: "filesystem",
        repoPath: "/local/repo",
        branch: "main",
        useByok: true,
      })
    );

    expect(res.status).toBe(201);
    expect(mockCheckByokKeyPreflight).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects — auto-start engine + keySource parity", () => {
  it("resolves the auto-start engine with NO preference (defers to the deploy), not claude_sdk", async () => {
    await POST(
      makeReq({
        name: "Defer Engine",
        repoType: "filesystem",
        repoPath: "/local/repo",
        branch: "main",
      })
    );

    // First arg must be undefined — hard-pinning "claude_sdk" was the bug.
    expect(mockResolveAuditBackend).toHaveBeenCalled();
    expect(mockResolveAuditBackend.mock.calls[0][0]).toBeUndefined();
  });

  it("on a CLI-configured deploy, a BYOK project's first run is keySource=managed (keyless CLI)", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "environment",
    });

    const res = await POST(
      makeReq({
        name: "CLI BYOK",
        repoType: "filesystem",
        repoPath: "/local/repo",
        branch: "main",
        useByok: true,
      })
    );

    expect(res.status).toBe(201);
    const runData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(runData.engine).toBe("claude_cli");
    expect(runData.keySource).toBe("managed");
  });

  it("on an SDK deploy, a BYOK project's first run is keySource=byok", async () => {
    // default mock returns claude_sdk (an Anthropic-key engine)
    const res = await POST(
      makeReq({
        name: "SDK BYOK",
        repoType: "filesystem",
        repoPath: "/local/repo",
        branch: "main",
        useByok: true,
      })
    );

    expect(res.status).toBe(201);
    const runData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(runData.engine).toBe("claude_sdk");
    expect(runData.keySource).toBe("byok");
  });
});

describe("POST /api/projects — engine picked in the wizard", () => {
  const superAdmin = { user: { id: "user-1", isSuperAdmin: true } };
  const fsProject = {
    name: "Engine Pick",
    repoType: "filesystem",
    repoPath: "/local/repo",
    branch: "main",
  };

  it("resolves the engine a super-admin picked", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });

    const res = await POST(makeReq({ ...fsProject, engine: "codex_cli" }));

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend.mock.calls[0][0]).toBe("codex_cli");
    expect(mockAuditRunCreate.mock.calls[0][0].data.engine).toBe("codex_cli");
  });

  it("ignores the engine of a user who is not a super-admin", async () => {
    const res = await POST(makeReq({ ...fsProject, engine: "codex_cli" }));

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend.mock.calls[0][0]).toBeUndefined();
    expect(mockAuditRunCreate.mock.calls[0][0].data.engine).toBe("claude_sdk");
  });

  it("stores the OpenRouter model on the first run", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });

    const res = await POST(
      makeReq({ ...fsProject, engine: "openrouter", engineModel: "x-ai/grok-4.6" })
    );

    expect(res.status).toBe(201);
    const runData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(runData.engine).toBe("openrouter");
    expect(runData.engineModel).toBe("x-ai/grok-4.6");
    expect(mockComputeOpenRouterCost).toHaveBeenCalledWith(
      "x-ai/grok-4.6",
      expect.any(Number),
      expect.any(Number)
    );
  });

  it("ignores the model of a user who is not a super-admin on the deploy's openrouter engine", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });

    const res = await POST(makeReq({ ...fsProject, engineModel: "x-ai/grok-4.6" }));

    expect(res.status).toBe(201);
    const runData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(runData.engine).toBe("openrouter");
    expect(runData.engineModel).toBeNull();
    expect(mockComputeOpenRouterCost).not.toHaveBeenCalledWith(
      "x-ai/grok-4.6",
      expect.any(Number),
      expect.any(Number)
    );
  });

  it("refuses a super-admin's model that is not curated, on the deploy's openrouter engine", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });

    const res = await POST(makeReq({ ...fsProject, engineModel: "acme/not-curated" }));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("OpenRouter requires a valid curated model.");
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("keeps engineModel null on a non-OpenRouter first run", async () => {
    const res = await POST(makeReq(fsProject));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate.mock.calls[0][0].data.engineModel).toBeNull();
  });

  it("checks an OpenRouter first run against the cap, like the launch gate", async () => {
    envState.DEFAULT_PROJECT_CAP_USD = 0.01;
    mockGetAuthSession.mockResolvedValue(superAdmin);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });

    const res = await POST(
      makeReq({ ...fsProject, engine: "openrouter", engineModel: "x-ai/grok-4.6" })
    );

    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("CAP_EXCEEDED");
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("rejects OpenRouter without a model", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);

    const res = await POST(makeReq({ ...fsProject, engine: "openrouter" }));

    expect(res.status).toBe(400);
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("answers 400 with the reason and creates nothing when the engine cannot run", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);
    mockResolveAuditBackend.mockRejectedValue(new Error("ANTHROPIC_API_KEY is not set"));

    const res = await POST(makeReq({ ...fsProject, engine: "claude_api" }));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("ANTHROPIC_API_KEY is not set");
    expect(mockProjectCreate).not.toHaveBeenCalled();
  });

  it("does not resolve an engine when the project is saved without a run", async () => {
    mockGetAuthSession.mockResolvedValue(superAdmin);

    const res = await POST(
      makeReq({ ...fsProject, autoStartFirstAudit: false, engine: "codex_cli" })
    );

    expect(res.status).toBe(201);
    expect(mockResolveAuditBackend).not.toHaveBeenCalled();
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects — auto-start estimate persistence", () => {
  it("persists the cost estimate fields on the first run (managed SDK)", async () => {
    const res = await POST(
      makeReq({
        name: "Estimate FS",
        repoType: "filesystem",
        repoPath: "/local/repo",
        branch: "main",
      })
    );

    expect(res.status).toBe(201);
    const runData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(runData.estimatedCostUsd).toBeGreaterThan(0);
    expect(runData.estimatedCostLowUsd).toBeGreaterThan(0);
    expect(runData.estimatedCostHighUsd).toBeGreaterThanOrEqual(
      runData.estimatedCostUsd
    );
    expect(runData.estimatedTokens).toBeGreaterThan(0);
    expect(runData.estimateBasis).toBe("model");
  });

  it("on codex_cli, leaves dollar fields null but keeps token + basis", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "environment",
    });

    const res = await POST(
      makeReq({
        name: "Estimate Codex",
        repoType: "filesystem",
        repoPath: "/local/repo",
        branch: "main",
      })
    );

    expect(res.status).toBe(201);
    const runData = mockAuditRunCreate.mock.calls[0][0].data;
    expect(runData.estimatedCostUsd).toBeNull();
    expect(runData.estimatedCostLowUsd).toBeNull();
    expect(runData.estimatedCostHighUsd).toBeNull();
    expect(runData.estimatedTokens).toBeGreaterThan(0);
    expect(runData.estimateBasis).toBe("model");
  });
});

describe("PATCH /api/projects/[id] — strict allowlist", () => {
  const makePatchReq = (id: string, body: object) =>
    new NextRequest(`http://localhost/api/projects/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const patchContext = (id: string) => ({ params: Promise.resolve({ id }) });

  const githubAppProject = {
    id: "p-app",
    userId: "user-1",
    name: "App repo",
    slug: "app-repo",
    repoType: "github_app",
    repoPath: "https://github.com/me/app.git",
    installationId: "inst-own",
    githubRepoId: BigInt(123456789),
    branch: "main",
    description: null,
    useByok: false,
    deletedAt: null,
  };
  const githubPatProject = {
    ...githubAppProject,
    id: "p-pat",
    name: "PAT repo",
    slug: "pat-repo",
    repoType: "github_pat",
    repoPath: "https://github.com/me/pat.git",
    installationId: null,
    githubRepoId: null,
  };
  const filesystemProject = {
    ...githubAppProject,
    id: "p-fs",
    name: "Folder",
    slug: "folder",
    repoType: "filesystem",
    repoPath: "/local/repo",
    installationId: null,
    githubRepoId: null,
  };

  // The source of a project is set at create and through Change source, which
  // checks access to the new repository. The generic PATCH refuses every key
  // outside name, branch, description and useByok.
  it.each([
    ["an installationId of another user", { installationId: "inst-of-another-user" }],
    ["a githubRepoId", { githubRepoId: "987654321" }],
    ["a repoPath", { repoPath: "https://github.com/someone-else/secret.git" }],
    ["a repoType", { repoType: "github_pat" }],
    ["an installationId beside an allowed field", { name: "Renamed", installationId: "inst-of-another-user" }],
    ["a key outside the allowlist", { userId: "user-2" }],
  ])("refuses %s with 400 and leaves the project unchanged", async (_case, body) => {
    mockProjectFindFirst.mockResolvedValue(githubAppProject);

    const res = await PATCH(makePatchReq("p-app", body), patchContext("p-app"));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Validation failed");
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  // A source field on a GitHub App project is a client error, never a server
  // error: the refusal comes from the allowlist, before any GitHub read or write,
  // even when the value matches the stored source.
  it.each([
    ["repoType", { repoType: "filesystem" }],
    ["repoPath", { repoPath: "https://github.com/me/other.git" }],
    ["the stored repoPath", { repoPath: githubAppProject.repoPath }],
    ["installationId", { installationId: "inst-other" }],
    ["the stored installationId", { installationId: githubAppProject.installationId }],
    ["githubRepoId as a string", { githubRepoId: "123456789" }],
    ["githubRepoId as a number", { githubRepoId: 123456789 }],
    ["a source field beside a branch change", { branch: "develop", repoPath: "https://github.com/me/other.git" }],
  ])("answers 4xx, never 500, to %s on a github_app project", async (_case, body) => {
    mockProjectFindFirst.mockResolvedValue(githubAppProject);

    const res = await PATCH(makePatchReq("p-app", body), patchContext("p-app"));

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect((await res.json()).error).toBe("Validation failed");
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["the stored repoPath", { repoPath: "/local/repo" }],
    ["the stored repoType", { repoType: "filesystem" }],
    ["a move to github", { repoType: "github_pat" }],
  ])("refuses %s on a filesystem project", async (_case, body) => {
    mockProjectFindFirst.mockResolvedValue(filesystemProject);

    const res = await PATCH(makePatchReq("p-fs", body), patchContext("p-fs"));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Validation failed");
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it.each([
    // The filesystem case keeps the branch: a branch change there runs git on
    // the folder (projects-filesystem-branch.test.ts).
    ["github_app", githubAppProject, "develop"],
    ["github_pat", githubPatProject, "develop"],
    ["filesystem", filesystemProject, "main"],
  ] as const)(
    "saves name, branch and description on a %s project",
    async (_type, project, branch) => {
      mockProjectFindFirst.mockResolvedValue(project);
      mockProjectUpdate.mockImplementation(async ({ data }: { data: object }) => ({
        ...project,
        ...data,
      }));

      const res = await PATCH(
        makePatchReq(project.id, {
          name: "Renamed",
          branch,
          description: "New description",
        }),
        patchContext(project.id)
      );

      expect(res.status).toBe(200);
      const updateCall = mockProjectUpdate.mock.calls[0][0];
      expect(updateCall.where).toEqual({ id: project.id });
      const writtenKeys = Object.entries(updateCall.data)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key)
        .sort();
      expect(writtenKeys).toEqual(["branch", "description", "name", "slug"]);
      expect(updateCall.data).toMatchObject({
        name: "Renamed",
        branch,
        description: "New description",
        slug: "renamed",
      });
      const body = await res.json();
      expect(body).toMatchObject({
        id: project.id,
        name: "Renamed",
        branch,
        description: "New description",
        repoType: project.repoType,
        repoPath: project.repoPath,
        installationId: project.installationId,
      });
    }
  );

  it("answers a github_app project with githubRepoId as a string", async () => {
    mockProjectFindFirst.mockResolvedValue(githubAppProject);
    mockProjectUpdate.mockImplementation(async ({ data }: { data: object }) => ({
      ...githubAppProject,
      ...data,
    }));

    const res = await PATCH(
      makePatchReq("p-app", { description: "New description" }),
      patchContext("p-app")
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.githubRepoId).toBe("123456789");
    expect(body.installationId).toBe("inst-own");
  });

  // The reader rule of GET: a disconnect written without a reason (a process
  // from before the column) reads as INSTALLATION_REMOVED; a connected project
  // has no reason.
  it.each([
    ["a disconnect without a reason", new Date("2026-11-01T00:00:00.000Z"), null, "INSTALLATION_REMOVED"],
    ["a disconnect with a reason", new Date("2026-11-01T00:00:00.000Z"), "REPO_REMOVED", "REPO_REMOVED"],
    ["a connected project with a stale reason", null, "REPO_REMOVED", null],
  ] as const)(
    "answers %s with the reason GET shows",
    async (_case, disconnectedAt, disconnectReason, expectedReason) => {
      const stored = { ...githubAppProject, disconnectedAt, disconnectReason };
      mockProjectFindFirst.mockResolvedValue(stored);
      mockProjectUpdate.mockImplementation(async ({ data }: { data: object }) => ({
        ...stored,
        ...data,
      }));

      const res = await PATCH(
        makePatchReq("p-app", { description: "New description" }),
        patchContext("p-app")
      );

      expect(res.status).toBe(200);
      expect((await res.json()).disconnectReason).toBe(expectedReason);
    }
  );

  it("answers githubRepoId null on a project without one", async () => {
    mockProjectFindFirst.mockResolvedValue(filesystemProject);
    mockProjectUpdate.mockImplementation(async ({ data }: { data: object }) => ({
      ...filesystemProject,
      ...data,
    }));

    const res = await PATCH(
      makePatchReq("p-fs", { description: "New description" }),
      patchContext("p-fs")
    );

    expect(res.status).toBe(200);
    expect((await res.json()).githubRepoId).toBeNull();
  });

  it("allows filesystem-only updates (name change)", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "user-1",
      repoType: "filesystem",
      repoPath: "/local/repo",
    });
    mockProjectUpdate.mockResolvedValue({ id: "p1", name: "Renamed" });
    const res = await PATCH(makePatchReq("p1", { name: "Renamed" }), {
      params: Promise.resolve({ id: "p1" }),
    });
    expect(res.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalled();
    // A rename recomputes the slug from the new name.
    const updateCall = mockProjectUpdate.mock.calls[0][0];
    expect(updateCall.data.slug).toBe("renamed");
  });

  it("does not recompute the slug when the name is unchanged", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "user-1",
      name: "Stable",
      repoType: "filesystem",
      repoPath: "/local/repo",
    });
    mockProjectUpdate.mockResolvedValue({ id: "p1" });
    const res = await PATCH(makePatchReq("p1", { name: "Stable" }), {
      params: Promise.resolve({ id: "p1" }),
    });
    expect(res.status).toBe(200);
    const updateCall = mockProjectUpdate.mock.calls[0][0];
    expect(updateCall.data.slug).toBeUndefined();
  });

  it("requires an Anthropic key before enabling BYOK", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "user-1",
      repoType: "filesystem",
      repoPath: "/local/repo",
    });
    mockHasAnthropicApiKey.mockResolvedValue(false);
    const res = await PATCH(makePatchReq("p1", { useByok: true }), {
      params: Promise.resolve({ id: "p1" }),
    });
    expect(res.status).toBe(400);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("allows enabling BYOK when the user has a key", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "user-1",
      repoType: "filesystem",
      repoPath: "/local/repo",
    });
    mockProjectUpdate.mockResolvedValue({ id: "p1", useByok: true });
    const res = await PATCH(makePatchReq("p1", { useByok: true }), {
      params: Promise.resolve({ id: "p1" }),
    });
    expect(res.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalledWith({
      where: { id: "p1" },
      data: { useByok: true },
    });
  });

  it("disables BYOK without a key check", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "user-1",
      repoType: "filesystem",
      repoPath: "/local/repo",
    });
    mockProjectUpdate.mockResolvedValue({ id: "p1", useByok: false });
    const res = await PATCH(makePatchReq("p1", { useByok: false }), {
      params: Promise.resolve({ id: "p1" }),
    });
    expect(res.status).toBe(200);
    expect(mockHasAnthropicApiKey).not.toHaveBeenCalled();
    expect(mockProjectUpdate).toHaveBeenCalledWith({
      where: { id: "p1" },
      data: { useByok: false },
    });
  });

  it.each([
    ["a repoType change away from github", { repoType: "filesystem" }],
    ["a repoPath change", { repoPath: "https://github.com/me/other.git" }],
  ])("refuses %s on a github_pat project", async (_case, body) => {
    mockProjectFindFirst.mockResolvedValue(githubPatProject);

    const res = await PATCH(makePatchReq("p-pat", body), patchContext("p-pat"));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Validation failed");
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });
});

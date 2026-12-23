import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));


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

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
// The cap reads the project's cycle and its spend; the BYOK pre-flight reads
// the user's stored Anthropic key.
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockUserFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
    },
    auditRun: { findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a) },
    apiUsage: { aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a) },
    user: { findUnique: (...a: unknown[]) => mockUserFindUnique(...a) },
  },
}));

// The real enforceUserRateLimit runs on this Redis answer.
const mockRedisRateLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/rate-limit", () => ({
  redisRateLimit: (...a: unknown[]) => mockRedisRateLimit(...a),
}));

// The deployment's engine. The launch gate around it is real.
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...a: unknown[]) => mockResolveAuditBackend(...a),
}));

const mockComputeOpenRouterCost = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost: (...a: unknown[]) => mockComputeOpenRouterCost(...a),
}));

// Only the GitHub access check is mocked; its refusal response is real.
const mockCheckProjectGithubAccess = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-access", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/repo-access")>();
  return {
    ...original,
    checkProjectGithubAccess: (...a: unknown[]) => mockCheckProjectGithubAccess(...a),
  };
});

const mockDetectAuditPhases = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: (...a: unknown[]) => mockDetectAuditPhases(...a),
}));

// The real FsWorkingCopyError class is kept.
const mockEnsureFsWorkingCopy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/fs-working-copy", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/repo/fs-working-copy")>();
  return {
    ...original,
    ensureFsWorkingCopy: (...a: unknown[]) => mockEnsureFsWorkingCopy(...a),
  };
});

// The activity reader runs on a real database in
// tests/db/audit/project-activity.test.ts. Default here: nothing else uses the
// project.
// Only the cost estimate reads the audit model: a call means the route priced the detection.
const mockGetAuditModel = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/models", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/models")>();
  mockGetAuditModel.mockImplementation(original.getAuditModel);
  return { ...original, getAuditModel: mockGetAuditModel };
});

const mockReadProjectActivity = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/project-activity", () => ({
  readProjectActivity: (...a: unknown[]) => mockReadProjectActivity(...a),
}));

import { Prisma } from "@/generated/prisma";
import { POST } from "@/app/api/projects/[id]/detect-phases/route";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { validateEnv } from "@/lib/env";
import { FsWorkingCopyError } from "@/lib/repo/fs-working-copy";

let projectSeq = 0;

function post(projectId: string) {
  return POST(
    new NextRequest(`http://localhost/api/projects/${projectId}/detect-phases`, {
      method: "POST",
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
}

function filesystemProject(id: string, overrides: { useByok?: boolean } = {}) {
  return {
    id,
    useByok: false,
    repoType: "filesystem",
    repoPath: "/srv/code/app",
    branch: "main",
    ...overrides,
  };
}

function githubAppProject(id: string) {
  return {
    id,
    useByok: false,
    repoType: "github_app",
    repoPath: "https://github.com/acme/widgets",
    branch: "main",
  };
}

function cappedAt(usd: string) {
  return {
    createdAt: new Date(),
    monthlyUsdCap: new Prisma.Decimal(usd),
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockReadProjectActivity.mockResolvedValue(null);
  // Detection never settles inside a test: the project stays "detecting".
  mockDetectAuditPhases.mockReturnValue(new Promise(() => {}));
  mockRedisRateLimit.mockResolvedValue({ limited: false, retryAfterMs: 0 });
  // Default: a CLI deployment, which has no key pre-flight and no cap.
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_cli",
    backend: "claude_cli",
    source: "auto",
  });
  mockCheckProjectGithubAccess.mockResolvedValue({ ok: true });
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(),
    monthlyUsdCap: null,
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
  mockUserFindUnique.mockResolvedValue(null);
  mockComputeOpenRouterCost.mockResolvedValue(new Prisma.Decimal("0.05"));
});

function nextProjectId(label: string): string {
  projectSeq += 1;
  return `${label}-${projectSeq}`;
}

describe("POST /api/projects/[id]/detect-phases — filesystem working copy", () => {
  it("refuses a busy checkout before preparing the copy and clears its local mark", async () => {
    const id = nextProjectId("busy");
    mockProjectFindFirst.mockResolvedValue(filesystemProject(id));
    acquireLock.mockResolvedValueOnce({ held: false, release: releaseProject });
    const res = await post(id);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "audit_in_progress" });
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
    expect((await post(id)).status).toBe(202);
  });

  it.each(["success", "failure"])("holds the checkout until detection finishes with %s", async (outcome) => {
    const id = nextProjectId("locked");
    mockProjectFindFirst.mockResolvedValue(filesystemProject(id));
    let finish!: () => void;
    mockDetectAuditPhases.mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = () => outcome === "success" ? resolve({ phases: [] }) : reject(new Error("failed"));
    }));
    expect((await post(id)).status).toBe(202);
    expect(acquireLock).toHaveBeenCalledWith(id);
    expect(releaseProject).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(releaseProject).toHaveBeenCalledOnce());
  });

  it("starts one detection when two requests arrive while the copy is being prepared", async () => {
    projectSeq += 1;
    const projectId = `fs-race-${projectSeq}`;
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    let finishCopy!: (path: string) => void;
    mockEnsureFsWorkingCopy.mockReturnValue(
      new Promise<string>((resolve) => {
        finishCopy = resolve;
      })
    );

    const first = post(projectId);
    const second = post(projectId);
    await vi.waitFor(() => expect(mockEnsureFsWorkingCopy).toHaveBeenCalled());
    finishCopy(`/clones/fs/${projectId}`);
    const responses = await Promise.all([first, second]);

    expect(responses.map((res) => res.status).sort()).toEqual([200, 202]);
    expect(mockEnsureFsWorkingCopy).toHaveBeenCalledTimes(1);
    expect(mockDetectAuditPhases).toHaveBeenCalledTimes(1);
    expect(mockDetectAuditPhases.mock.calls[0][1]).toBe(`/clones/fs/${projectId}`);
  });

  it("answers 400 with the code and a fixed message, and a later request can retry", async () => {
    projectSeq += 1;
    const projectId = `fs-fail-${projectSeq}`;
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockEnsureFsWorkingCopy.mockRejectedValueOnce(
      new FsWorkingCopyError("copy_failed", "EACCES: open /var/lib/vibeaudit/clones/fs/.x.tmp-1/a")
    );

    const res = await post(projectId);

    expect(releaseProject).toHaveBeenCalledOnce();
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.errors).toEqual({ code: "copy_failed" });
    expect(body.error).not.toContain("/var/lib/vibeaudit");
    expect(body.error).not.toContain("EACCES");
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();

    mockEnsureFsWorkingCopy.mockResolvedValueOnce(`/clones/fs/${projectId}`);
    const retry = await post(projectId);
    expect(retry.status).toBe(202);
    expect(mockDetectAuditPhases).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/projects/[id]/detect-phases — GitHub and access", () => {
  it("a GitHub project reads the managed clone and makes no working copy", async () => {
    const projectId = nextProjectId("gh");
    mockProjectFindFirst.mockResolvedValue(githubAppProject(projectId));

    const res = await post(projectId);

    expect(res.status).toBe(202);
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    const localPath = mockDetectAuditPhases.mock.calls[0][1] as string;
    expect(localPath).toMatch(new RegExp(`[\\\\/]${projectId}$`));
    expect(localPath).not.toMatch(new RegExp(`[\\\\/]fs[\\\\/]${projectId}$`));
    expect(localPath).not.toContain("github.com");
  });

  it("answers 401 without a session and starts nothing", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await post(nextProjectId("anon"));

    expect(res.status).toBe(401);
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });

  it("answers 404 for a project the user does not own, scoped to the user", async () => {
    const projectId = nextProjectId("foreign");
    mockProjectFindFirst.mockResolvedValue(null);

    const res = await post(projectId);

    expect(res.status).toBe(404);
    expect(mockProjectFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: projectId, userId: "user-1", deletedAt: null },
      })
    );
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/[id]/detect-phases — while an audit runs", () => {
  // The runner reads the phases once, when the audit starts, and the run page
  // reads `currentPhase` against the stored phases. New phases during a run
  // would name the wrong domain as the one in progress.
  it("answers 409 and starts nothing while the project has an active audit", async () => {
    const projectId = nextProjectId("busy");
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockReadProjectActivity.mockResolvedValue({ kind: "run", auditRunId: "run-1" });

    const res = await post(projectId);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "audit_in_progress", auditRunId: "run-1" });
    expect(mockReadProjectActivity).toHaveBeenCalledExactlyOnceWith(projectId);
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });

  // A re-audit re-scores a COMPLETED run, so no run status shows it; it reads
  // the stored phases like a full audit does.
  it("answers 409 and starts nothing while a single-domain re-audit runs", async () => {
    const projectId = nextProjectId("reaudit");
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockReadProjectActivity.mockResolvedValue({ kind: "audit-one", auditRunId: "run-done" });

    const res = await post(projectId);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "audit_in_progress", auditRunId: "run-done" });
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });

  // A re-audit lock written before it carried a run id names no run: the body
  // then has no run id rather than an empty one.
  it("answers 409 without a run id while a re-audit with no known run runs", async () => {
    const projectId = nextProjectId("reaudit-no-run");
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockReadProjectActivity.mockResolvedValue({ kind: "audit-one", auditRunId: "" });

    const res = await post(projectId);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "audit_in_progress" });
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });

  it("answers 500 and starts nothing when the re-audit lock cannot be read", async () => {
    const projectId = nextProjectId("unreadable");
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockReadProjectActivity.mockRejectedValue(new Error("Redis is down"));

    const res = await post(projectId);

    expect(res.status).toBe(500);
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });

  it("detects once the audit has ended, because a refused request leaves no mark", async () => {
    const projectId = nextProjectId("later");
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockEnsureFsWorkingCopy.mockResolvedValue(`/clones/fs/${projectId}`);
    mockReadProjectActivity.mockResolvedValueOnce({ kind: "run", auditRunId: "run-1" });

    expect((await post(projectId)).status).toBe(409);
    expect((await post(projectId)).status).toBe(202);
    expect(mockDetectAuditPhases).toHaveBeenCalledTimes(1);
  });
});

// Detection is a paid model call: it runs on the engine and the key a launch of
// the project would use, under the same refusals.
describe("POST /api/projects/[id]/detect-phases — the engine and the key", () => {
  function onClaudeApi() {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_api",
      backend: "claude_api",
      source: "auto",
    });
  }

  it("runs a BYOK project on the project's engine and the user's key, outside the cap", async () => {
    const projectId = nextProjectId("byok");
    onClaudeApi();
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId, { useByok: true }));
    mockEnsureFsWorkingCopy.mockResolvedValue(`/clones/fs/${projectId}`);
    mockUserFindUnique.mockResolvedValue({
      anthropicApiKeyEncrypted: "enc",
      anthropicApiKeyStatus: "valid",
    });

    const res = await post(projectId);

    expect(res.status).toBe(202);
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(undefined, { allowMissingApiKey: true });
    expect(mockDetectAuditPhases).toHaveBeenCalledExactlyOnceWith(
      projectId,
      `/clones/fs/${projectId}`,
      { userId: "user-1", engine: "claude_api", engineModel: null, keySource: "byok", signal: projectSignal }
    );
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
    expect(mockGetAuditModel).not.toHaveBeenCalled();
  });

  it.each([
    ["no saved key", null, 400, "Add your Anthropic API key before running this BYOK project"],
    [
      "a key marked invalid",
      { anthropicApiKeyEncrypted: "enc", anthropicApiKeyStatus: "invalid" },
      403,
      "Your Anthropic API key is marked invalid. Test or replace it in Settings → Integrations.",
    ],
  ])("refuses a BYOK project with %s and starts nothing", async (_case, user, status, error) => {
    const projectId = nextProjectId("byok-refused");
    onClaudeApi();
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId, { useByok: true }));
    mockEnsureFsWorkingCopy.mockResolvedValue(`/clones/fs/${projectId}`);
    mockUserFindUnique.mockResolvedValue(user);

    const res = await post(projectId);

    expect(res.status).toBe(status);
    expect((await res.json()).error).toBe(error);
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();

    // A refusal leaves no "detecting" mark: the request after the fix starts.
    mockUserFindUnique.mockResolvedValue({
      anthropicApiKeyEncrypted: "enc",
      anthropicApiKeyStatus: "valid",
    });
    expect((await post(projectId)).status).toBe(202);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("answers 402 CAP_EXCEEDED on the instance key over the cap, priced at one detection", async () => {
    // The price below is the Sonnet rate: the developer's own AUDIT_MODEL must not change it.
    vi.stubEnv("AUDIT_MODEL", "claude-sonnet-4-6");
    const projectId = nextProjectId("capped");
    onClaudeApi();
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockProjectFindUnique.mockResolvedValue(cappedAt("0.01"));

    const res = await post(projectId);

    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe("CAP_EXCEEDED");
    // 30k input × $3/M + 2k output × $15/M on the instance's audit model.
    expect(body.details.projectedCost).toBe(0.12);
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });

  it("prices an OpenRouter detection at the default OpenRouter model", async () => {
    const projectId = nextProjectId("openrouter");
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockProjectFindUnique.mockResolvedValue(cappedAt("0.01"));

    const res = await post(projectId);

    expect(res.status).toBe(402);
    expect((await res.json()).details.projectedCost).toBe(0.05);
    expect(mockComputeOpenRouterCost).toHaveBeenCalledExactlyOnceWith(
      defaultOpenRouterModelId(),
      30_000,
      2_000
    );
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });

  it("prices nothing for a CLI detection, which the cap does not bound", async () => {
    const projectId = nextProjectId("cli-unpriced");
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockEnsureFsWorkingCopy.mockResolvedValue(`/clones/fs/${projectId}`);

    const res = await post(projectId);

    expect(res.status).toBe(202);
    expect(mockGetAuditModel).not.toHaveBeenCalled();
    expect(mockComputeOpenRouterCost).not.toHaveBeenCalled();
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
  });

  it("answers a second request during a detection with 'detecting', even over the cap", async () => {
    const projectId = nextProjectId("dup-over-cap");
    onClaudeApi();
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockEnsureFsWorkingCopy.mockResolvedValue(`/clones/fs/${projectId}`);
    mockProjectFindUnique.mockResolvedValue(cappedAt("10"));
    expect((await post(projectId)).status).toBe(202);

    // The first detection's spend now fills the cap: the duplicate still sees it run.
    mockProjectFindUnique.mockResolvedValue(cappedAt("0.01"));
    const res = await post(projectId);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "detecting" });
    expect(mockDetectAuditPhases).toHaveBeenCalledTimes(1);
  });

  it("runs the instance key within the cap on the deployment's engine", async () => {
    const projectId = nextProjectId("managed");
    onClaudeApi();
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockEnsureFsWorkingCopy.mockResolvedValue(`/clones/fs/${projectId}`);
    mockProjectFindUnique.mockResolvedValue(cappedAt("10"));

    const res = await post(projectId);

    expect(res.status).toBe(202);
    expect(mockApiUsageAggregate).toHaveBeenCalledTimes(1);
    expect(mockDetectAuditPhases).toHaveBeenCalledExactlyOnceWith(
      projectId,
      `/clones/fs/${projectId}`,
      { userId: "user-1", engine: "claude_api", engineModel: null, keySource: "managed", signal: projectSignal }
    );
  });
});

describe("POST /api/projects/[id]/detect-phases — per-user limit", () => {
  it("answers 429 with Retry-After over the limit and starts nothing", async () => {
    const projectId = nextProjectId("limited");
    mockProjectFindFirst.mockResolvedValue(filesystemProject(projectId));
    mockRedisRateLimit.mockResolvedValue({ limited: true, retryAfterMs: 42_000 });

    const res = await post(projectId);

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("42");
    expect(mockRedisRateLimit).toHaveBeenCalledExactlyOnceWith("rl:user:user-1:detect-phases", {
      windowMs: 60_000,
      maxRequests: validateEnv().RATE_LIMIT_RECHECK_PER_MIN,
    });
    expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/[id]/detect-phases — GitHub App access", () => {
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
  ])("refuses a %s project and starts nothing", async (_code, failure, status, body) => {
    const projectId = nextProjectId("gh-refused");
    mockProjectFindFirst.mockResolvedValue(githubAppProject(projectId));
    mockCheckProjectGithubAccess.mockResolvedValue({ ok: false, failure });

    const res = await post(projectId);

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    expect(mockCheckProjectGithubAccess).toHaveBeenCalledExactlyOnceWith(projectId);
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });
});

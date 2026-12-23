// @vitest-environment node
/**
 * POST /api/projects and POST /api/projects/[id]/runs count against one
 * per-user launch budget. The unit tests of each route mock the limiter; here
 * the real enforceUserRateLimit → redisRateLimit runs against a simulated
 * Redis, so a project create and a run launch hit the same counter.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const redisStore = vi.hoisted(
  () => new Map<string, { count: number; expireAt: number }>()
);
const clock = vi.hoisted(() => ({ now: 0 }));

// The fixed-window Lua script of src/lib/rate-limit.ts, run on a Map.
vi.mock("@/lib/queue/client", () => ({
  createRedisConnection: () => ({
    eval: async (
      _script: string,
      _numkeys: number,
      key: string,
      windowMsStr: string
    ) => {
      const windowMs = Number(windowMsStr);
      const entry = redisStore.get(key);
      if (!entry || entry.expireAt <= clock.now) {
        redisStore.set(key, { count: 1, expireAt: clock.now + windowMs });
        return [1, windowMs];
      }
      entry.count++;
      return [entry.count, entry.expireAt - clock.now];
    },
    status: "ready",
    on() {
      return this;
    },
    setMaxListeners() {
      return this;
    },
  }),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const LIMIT_PER_MIN = 3;

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    DEFAULT_PROJECT_CAP_USD: undefined,
    AUDIT_AUTO_START_ENABLED: true,
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
    RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: LIMIT_PER_MIN,
  }),
}));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

// The run route reads the single-domain re-audit lock before the limit.
vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLock: vi.fn().mockResolvedValue({ status: "idle" }),
  readAuditOneLockStrict: vi.fn().mockResolvedValue({ status: "idle" }),
}));

const mockProjectCreate = vi.hoisted(() => vi.fn());
const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      create: (...a: unknown[]) => mockProjectCreate(...a),
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
      create: (...a: unknown[]) => mockAuditRunCreate(...a),
    },
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));

// The filesystem allow-list and the branch check have their own tests; here
// they let a valid filesystem request reach the create.
vi.mock("@/lib/audit/tools/path-guard", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/audit/tools/path-guard")>();
  return {
    ...original,
    assertFilesystemRepoAllowed: vi.fn(async (repoPath: string) => repoPath),
  };
});

vi.mock("@/lib/repo/fs-branches", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/repo/fs-branches")>();
  return { ...original, assertFsSourceBranch: vi.fn(async () => undefined) };
});

const mockEnqueueForPhase = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/enqueue-for-phase", () => ({
  enqueueForPhase: (...a: unknown[]) => mockEnqueueForPhase(...a),
}));

import { POST as createProject } from "@/app/api/projects/route";
import { POST as createRun } from "@/app/api/projects/[id]/runs/route";

function sessionOf(userId: string) {
  return { user: { id: userId, role: "USER", isSuperAdmin: false } };
}

function projectRequest() {
  return new NextRequest("http://localhost/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Auto-start off: the create is the only write, and no engine is resolved.
    body: JSON.stringify({
      name: `Shared budget ${crypto.randomUUID()}`,
      repoPath: "/repos/shared-budget",
      repoType: "filesystem",
      branch: "main",
      autoStartFirstAudit: false,
    }),
  });
}

// A launch whose body fails validation. The route checks the limit before the
// body: a 400 shows the limit let the launch through, and no run is created.
function runRequestPastTheLimit() {
  return new NextRequest("http://localhost/api/projects/p1/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ comparative: "not-a-boolean" }),
  });
}

const ctx = { params: Promise.resolve({ id: "p1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  redisStore.clear();
  clock.now = 0;
  mockGetAuthSession.mockResolvedValue(sessionOf("user-1"));
  // The run route reads project p1; the create route's duplicate check finds none.
  mockProjectFindFirst.mockImplementation(async ({ where }: { where: { id?: string } }) =>
    where.id === "p1"
      ? {
          id: "p1",
          userId: "user-1",
          repoType: "filesystem",
          repoPath: "/repos/shared-budget",
          branch: "main",
          disconnectedAt: null,
        }
      : null
  );
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockProjectCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: `proj-${crypto.randomUUID()}`,
    githubRepoId: null,
    ...data,
  }));
  mockTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({
      project: {
        create: (...a: unknown[]) => mockProjectCreate(...a),
        findMany: async () => [],
      },
    })
  );
});

describe("one launch budget for project creates and run launches", () => {
  it("project creates use up the budget, so the next run launch answers 429", async () => {
    for (let i = 0; i < LIMIT_PER_MIN; i++) {
      expect((await createProject(projectRequest())).status).toBe(201);
    }

    const launch = await createRun(runRequestPastTheLimit(), ctx);

    expect(launch.status).toBe(429);
    expect(launch.headers.get("Retry-After")).toBe("60");
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockEnqueueForPhase).not.toHaveBeenCalled();
  });

  it("run launches use up the budget, so the next project create answers 429", async () => {
    for (let i = 0; i < LIMIT_PER_MIN; i++) {
      expect((await createRun(runRequestPastTheLimit(), ctx)).status).toBe(400);
    }

    const create = await createProject(projectRequest());

    expect(create.status).toBe(429);
    expect(mockProjectCreate).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("a mix inside the limit passes, and the request after it answers 429", async () => {
    expect((await createProject(projectRequest())).status).toBe(201);
    expect((await createRun(runRequestPastTheLimit(), ctx)).status).toBe(400);
    expect((await createProject(projectRequest())).status).toBe(201);

    expect((await createRun(runRequestPastTheLimit(), ctx)).status).toBe(429);
    expect((await createProject(projectRequest())).status).toBe(429);
    expect(mockProjectCreate).toHaveBeenCalledTimes(2);
  });

  it("the budget is per user: another user's creates do not count", async () => {
    for (let i = 0; i < LIMIT_PER_MIN; i++) await createProject(projectRequest());
    expect((await createProject(projectRequest())).status).toBe(429);

    mockGetAuthSession.mockResolvedValue(sessionOf("user-2"));

    expect((await createProject(projectRequest())).status).toBe(201);
  });

  it("the budget comes back when the window ends", async () => {
    for (let i = 0; i < LIMIT_PER_MIN; i++) await createProject(projectRequest());
    expect((await createRun(runRequestPastTheLimit(), ctx)).status).toBe(429);

    clock.now += 60_000;

    expect((await createRun(runRequestPastTheLimit(), ctx)).status).toBe(400);
  });

  it("a launch that returns the run waiting for checklist approval uses no budget", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "waiting-run",
      slug: "waiting-run",
      status: "AWAITING_CHECKLIST_APPROVAL",
    });
    for (let i = 0; i < LIMIT_PER_MIN + 2; i++) {
      const launch = await createRun(runRequestPastTheLimit(), ctx);
      expect(launch.status).toBe(200);
      await expect(launch.json()).resolves.toMatchObject({ existing: true, id: "waiting-run" });
    }

    for (let i = 0; i < LIMIT_PER_MIN; i++) {
      expect((await createProject(projectRequest())).status).toBe(201);
    }
  });
});

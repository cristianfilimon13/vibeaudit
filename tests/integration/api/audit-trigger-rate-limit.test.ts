import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Exercises the real enforceUserRateLimit → redisRateLimit wiring on the
// audit-one trigger against a simulated Redis. The key is
// rl:user:{userId}:audit-trigger — independent of projectId — so the limit is
// global per-user across all projects.
//
// The runs-route's DB idempotency guard (return active run on a second trigger)
// is left covered by project-runs.test.ts, which now runs with the rate limiter
// wired in (enforceUserRateLimit mocked to null there).
const redisStore = vi.hoisted(
  () => new Map<string, { count: number; expireAt: number }>()
);
const clock = vi.hoisted(() => ({ now: 0 }));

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
    // src/lib/rate-limit.ts opens its own connection with createRedisConnection.
    status: "ready",
    on() {
      return this;
    },
    setMaxListeners() {
      return this;
    },
  }),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: 10,
    AUDIT_ONE_LOCK_TTL_MS: 900_000,
  }),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      // Every column the route selects; a GitHub project needs no working copy.
      findFirst: vi.fn().mockResolvedValue({
        id: "p1",
        useByok: false,
        repoType: "github_pat",
        repoPath: "https://github.com/o/r",
        branch: "main",
      }),
      findUnique: vi.fn().mockResolvedValue({
        createdAt: new Date(),
        monthlyUsdCap: null,
        capOverrideUsd: null,
        capOverrideExpiresAt: null,
      }),
    },
    apiUsage: { aggregate: vi.fn().mockResolvedValue({ _sum: { costUsd: null } }) },
    auditRun: {
      // audit-one checks for an active run (status IN […]) then looks up the
      // latest COMPLETED run to re-score. No active run; a COMPLETED run exists.
      findFirst: vi.fn().mockImplementation(async ({ where }) =>
        where?.status &&
        typeof where.status === "object" &&
        "in" in (where.status as object)
          ? null
          : { id: "completed-1" }
      ),
    },
  },
}));

// audit-one enqueues a durable single-domain job rather than running it inline.
vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: vi.fn().mockResolvedValue({}) }),
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi
    .fn()
    .mockResolvedValue({ engine: "claude_api", backend: "claude_api", source: "auto" }),
}));

vi.mock("@/lib/audit/audit-one-lock", () => ({
  acquireAuditOneLock: vi.fn().mockResolvedValue("tok-1"),
  releaseAuditOneLock: vi.fn().mockResolvedValue(undefined),
  renewAuditOneLock: vi.fn().mockResolvedValue(undefined),
  markAuditOneLockFailed: vi.fn().mockResolvedValue(undefined),
  readAuditOneLock: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { POST } from "@/app/api/projects/[id]/audit-one/route";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (id: string) =>
  new NextRequest(`http://localhost/api/projects/${id}/audit-one`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ domain: "SECURITY" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  redisStore.clear();
  clock.now = 0;
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER" } });
});

describe("per-user audit-trigger rate limit", () => {
  it("returns 429 on the 11th trigger within the window, counting across projects", async () => {
    // Alternate between two projects to prove the limit is global per-user.
    for (let i = 0; i < 10; i++) {
      const projectId = i % 2 === 0 ? "p1" : "p2";
      const res = await POST(makeReq(projectId), makeCtx(projectId));
      expect(res.status).toBe(202);
    }
    const eleventh = await POST(makeReq("p3"), makeCtx("p3"));
    expect(eleventh.status).toBe(429);
    expect(eleventh.headers.get("Retry-After")).toBeTruthy();
  });

  it("is per-user — a different user starts with a fresh budget", async () => {
    for (let i = 0; i < 11; i++) await POST(makeReq("p1"), makeCtx("p1"));

    mockGetAuthSession.mockResolvedValue({ user: { id: "user-2", role: "USER" } });
    const res = await POST(makeReq("p1"), makeCtx("p1"));
    expect(res.status).toBe(202);
  });
});

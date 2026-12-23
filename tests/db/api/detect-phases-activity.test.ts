/**
 * POST /api/projects/[id]/detect-phases refuses while something else uses the
 * project: a run that holds the run slot (a run that waits for checklist
 * approval included) or a single-domain re-audit. The route test mocks the
 * activity reader, and the reader's test calls it alone. Here the route and the
 * real reader run together against the real DB, with `@/lib/prisma` pointed at
 * the rolled-back test transaction. Only the re-audit lock (Redis) is stubbed.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditRunStatus } from "@/generated/prisma";
import type { AuditOneLockState } from "@/lib/audit/audit-one-lock";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const dbState = vi.hoisted(() => ({ client: null as unknown }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) {
          throw new Error("Real-DB test client is not set");
        }
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ RATE_LIMIT_RECHECK_PER_MIN: 10 }),
}));

const mockEnforceUserRateLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: (...a: unknown[]) => mockEnforceUserRateLimit(...a),
}));

const mockReadAuditOneLockStrict = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/audit-one-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/audit-one-lock")>()),
  readAuditOneLockStrict: (...a: unknown[]) => mockReadAuditOneLockStrict(...a),
}));

// The access check is the step after the activity check. It refuses here, so a
// request that passes the activity check stops at it with 503 and nothing is
// detected. The refusal response is the route's real one.
const mockCheckProjectGithubAccess = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-access")>()),
  checkProjectGithubAccess: (...a: unknown[]) => mockCheckProjectGithubAccess(...a),
}));

const mockDetectAuditPhases = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: (...a: unknown[]) => mockDetectAuditPhases(...a),
}));

import { POST as detectPhases } from "@/app/api/projects/[id]/detect-phases/route";
import { RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";

const SLOT_STATUSES: AuditRunStatus[] = [...RUN_SLOT_STATUSES];
const ENDED_STATUSES: AuditRunStatus[] = ["COMPLETED", "FAILED", "CANCELED"];

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

function detectRequest(projectId: string) {
  return new NextRequest(`http://localhost/api/projects/${projectId}/detect-phases`, {
    method: "POST",
  });
}

async function withRealTx<T>(fn: (tx: TxClient) => Promise<T>): Promise<T> {
  return withTx(async (tx) => {
    dbState.client = tx;
    try {
      return await fn(tx);
    } finally {
      dbState.client = null;
    }
  });
}

async function seedUser(tx: TxClient) {
  return tx.user.create({
    data: { email: `detect-${crypto.randomUUID()}@example.com` },
  });
}

async function seedProject(tx: TxClient, userId: string) {
  return tx.project.create({
    data: {
      userId,
      name: `Detect ${crypto.randomUUID()}`,
      slug: `detect-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-detect-activity",
      repoStatus: "READY",
    },
  });
}

async function seedRun(
  tx: TxClient,
  projectId: string,
  status: AuditRunStatus,
  extra: { deletedAt?: Date } = {},
) {
  return tx.auditRun.create({
    data: { projectId, slug: `run-${crypto.randomUUID()}`, status, ...extra },
  });
}

function signIn(userId: string) {
  mockGetAuthSession.mockResolvedValue({
    user: { id: userId, role: "USER", isSuperAdmin: false },
  });
}

function auditing(runId: string | null): AuditOneLockState {
  return {
    status: "auditing",
    domain: "SECURITY",
    runId,
    startedAt: Date.now(),
    elapsed: 0,
    phase: null,
    phaseElapsed: null,
  };
}

async function expectPastTheActivityCheck(response: Response) {
  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toEqual({ error: "github_unavailable" });
  expect(mockCheckProjectGithubAccess).toHaveBeenCalledTimes(1);
  expect(mockDetectAuditPhases).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.client = null;
  mockGetAuthSession.mockResolvedValue(null);
  mockEnforceUserRateLimit.mockResolvedValue(null);
  mockReadAuditOneLockStrict.mockResolvedValue({ status: "idle" });
  mockCheckProjectGithubAccess.mockResolvedValue({
    ok: false,
    failure: { code: "github_unavailable", status: 503 },
  });
});

describe("POST /api/projects/[id]/detect-phases — a run that holds the slot", () => {
  it.each(SLOT_STATUSES)("answers 409 audit_in_progress with the id of a %s run", async (status) => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const project = await seedProject(tx, user.id);
      const run = await seedRun(tx, project.id, status);
      signIn(user.id);

      const response = await detectPhases(detectRequest(project.id), ctx(project.id));

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: "audit_in_progress",
        auditRunId: run.id,
      });
      expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
      expect(mockDetectAuditPhases).not.toHaveBeenCalled();
    });
  });

  it.each(ENDED_STATUSES)("goes on past a %s run", async (status) => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const project = await seedProject(tx, user.id);
      await seedRun(tx, project.id, status);
      signIn(user.id);

      await expectPastTheActivityCheck(
        await detectPhases(detectRequest(project.id), ctx(project.id)),
      );
    });
  });

  it("goes on past a deleted run that waits for checklist approval", async () => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const project = await seedProject(tx, user.id);
      await seedRun(tx, project.id, "AWAITING_CHECKLIST_APPROVAL", { deletedAt: new Date() });
      signIn(user.id);

      await expectPastTheActivityCheck(
        await detectPhases(detectRequest(project.id), ctx(project.id)),
      );
    });
  });

  it("goes on when the waiting run belongs to another project of the same user", async () => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const project = await seedProject(tx, user.id);
      const sibling = await seedProject(tx, user.id);
      await seedRun(tx, sibling.id, "AWAITING_CHECKLIST_APPROVAL");
      signIn(user.id);

      await expectPastTheActivityCheck(
        await detectPhases(detectRequest(project.id), ctx(project.id)),
      );
    });
  });
});

describe("POST /api/projects/[id]/detect-phases — a single-domain re-audit", () => {
  it("answers 409 with the re-scored run's id while a re-audit runs on a COMPLETED run", async () => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const project = await seedProject(tx, user.id);
      const run = await seedRun(tx, project.id, "COMPLETED");
      mockReadAuditOneLockStrict.mockResolvedValue(auditing(run.id));
      signIn(user.id);

      const response = await detectPhases(detectRequest(project.id), ctx(project.id));

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: "audit_in_progress",
        auditRunId: run.id,
      });
      expect(mockReadAuditOneLockStrict).toHaveBeenCalledWith(project.id);
    });
  });
});

describe("POST /api/projects/[id]/detect-phases — who may ask", () => {
  it("answers 401 without a session and reads nothing", async () => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const project = await seedProject(tx, user.id);
      await seedRun(tx, project.id, "AWAITING_CHECKLIST_APPROVAL");

      const response = await detectPhases(detectRequest(project.id), ctx(project.id));

      expect(response.status).toBe(401);
      expect(mockEnforceUserRateLimit).not.toHaveBeenCalled();
      expect(mockReadAuditOneLockStrict).not.toHaveBeenCalled();
    });
  });

  it("answers 404 for another user's project and names none of its runs", async () => {
    await withRealTx(async (tx) => {
      const owner = await seedUser(tx);
      const project = await seedProject(tx, owner.id);
      const run = await seedRun(tx, project.id, "AWAITING_CHECKLIST_APPROVAL");
      const stranger = await seedUser(tx);
      signIn(stranger.id);

      const response = await detectPhases(detectRequest(project.id), ctx(project.id));

      expect(response.status).toBe(404);
      expect(JSON.stringify(await response.json())).not.toContain(run.id);
      expect(mockEnforceUserRateLimit).not.toHaveBeenCalled();
      expect(mockReadAuditOneLockStrict).not.toHaveBeenCalled();
    });
  });
});

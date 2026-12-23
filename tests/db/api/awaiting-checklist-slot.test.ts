/**
 * A run that waits for checklist approval holds its project's run slot, like a
 * running one. Deleting the project cancels it, and a new launch on the project
 * hands it back as the existing run instead of trying to create a second one.
 *
 * The routes run against the real DB, with `@/lib/prisma` pointed at the
 * rolled-back test transaction. The DELETE route opens its own
 * `prisma.$transaction`; inside the test transaction it runs on the same client.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditRunStatus } from "@/generated/prisma";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const dbState = vi.hoisted(() => ({ client: null as unknown }));

const sweep = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/run-jobs", () => ({ removeQueuedJobsForRun: sweep }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) {
          throw new Error("Real-DB test client is not set");
        }
        if (prop === "$transaction") {
          return (fn: (tx: unknown) => unknown) => fn(dbState.client);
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
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
    DEFAULT_PROJECT_CAP_USD: null,
    GITHUB_APP_SLUG: null,
    RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: 10,
  }),
}));

// The launch steps after the idempotent lookup. A launch that finds the
// waiting run never reaches them; mocked so a miss stays offline.
const mockReadAuditOneLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLock: (...a: unknown[]) => mockReadAuditOneLock(...a),
}));

const mockEnforceUserRateLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: (...a: unknown[]) => mockEnforceUserRateLimit(...a),
}));

const mockEnqueueForPhase = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/enqueue-for-phase", () => ({
  enqueueForPhase: (...a: unknown[]) => mockEnqueueForPhase(...a),
}));

import { DELETE as deleteProject } from "@/app/api/projects/[id]/route";
import { POST as launchRun } from "@/app/api/projects/[id]/runs/route";
import { RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";

// Every status that holds the slot, read from the one shared set.
const SLOT_STATUSES: AuditRunStatus[] = [...RUN_SLOT_STATUSES];

describe("the run slot set", () => {
  it("holds a run that waits for checklist approval", () => {
    expect(SLOT_STATUSES).toContain("AWAITING_CHECKLIST_APPROVAL");
  });
});

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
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

async function seedProjectWithRun(tx: TxClient, status: AuditRunStatus) {
  const user = await tx.user.create({
    data: { email: `slot-${crypto.randomUUID()}@example.com` },
  });
  const project = await tx.project.create({
    data: {
      userId: user.id,
      name: `Project ${crypto.randomUUID()}`,
      slug: `project-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-awaiting-slot",
    },
  });
  const run = await tx.auditRun.create({
    data: { projectId: project.id, status, slug: `run-${crypto.randomUUID()}` },
  });
  mockGetAuthSession.mockResolvedValue({
    user: { id: user.id, role: "USER", isSuperAdmin: false },
  });
  return { project, run };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.client = null;
  mockGetAuthSession.mockResolvedValue(null);
  mockReadAuditOneLock.mockResolvedValue({ status: "idle" });
  mockEnforceUserRateLimit.mockResolvedValue(null);
  mockEnqueueForPhase.mockResolvedValue(undefined);
});

describe("DELETE /api/projects/[id] — a run that holds the slot", () => {
  it("skips terminal runs", async () => {
    await withRealTx(async (tx) => {
      const { project } = await seedProjectWithRun(tx, "COMPLETED");
      const response = await deleteProject(
        new NextRequest(`http://localhost/api/projects/${project.id}`, { method: "DELETE" }),
        ctx(project.id),
      );
      expect(response.status).toBe(200);
      expect(sweep).not.toHaveBeenCalled();
    });
  });

  it.each(SLOT_STATUSES)("cancels a %s run with the project", async (status) => {
    await withRealTx(async (tx) => {
      const { project, run } = await seedProjectWithRun(tx, status);

      const response = await deleteProject(
        new NextRequest(`http://localhost/api/projects/${project.id}`, { method: "DELETE" }),
        ctx(project.id),
      );

      expect(response.status).toBe(200);
      const after = await tx.auditRun.findUniqueOrThrow({
        where: { id: run.id },
        select: { status: true, canceledBy: true, canceledAt: true },
      });
      expect(sweep).toHaveBeenCalledExactlyOnceWith(run.id);
      expect(after.status).toBe("CANCELED");
      expect(after.canceledBy).toBe("project_delete");
      expect(after.canceledAt).toBeInstanceOf(Date);
      const deleted = await tx.project.findUniqueOrThrow({
        where: { id: project.id },
        select: { deletedAt: true },
      });
      expect(deleted.deletedAt).toBeInstanceOf(Date);
    });
  });
});

describe("POST /api/projects/[id]/runs — a run that holds the slot", () => {
  it.each(SLOT_STATUSES)("returns the %s run as the existing run", async (status) => {
    await withRealTx(async (tx) => {
      const { project, run } = await seedProjectWithRun(tx, status);

      const response = await launchRun(
        new NextRequest(`http://localhost/api/projects/${project.id}/runs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
        ctx(project.id),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        existing: true,
        id: run.id,
        slug: run.slug,
        status,
      });
      // The lookup answered: no launch step ran and no second run exists.
      expect(mockEnforceUserRateLimit).not.toHaveBeenCalled();
      expect(mockEnqueueForPhase).not.toHaveBeenCalled();
      expect(await tx.auditRun.count({ where: { projectId: project.id } })).toBe(1);
    });
  });
});

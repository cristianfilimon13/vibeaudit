/**
 * The widened run slot.
 *
 * The partial unique index `audit_runs_one_active_per_project` must enumerate
 * RUN_SLOT_STATUSES verbatim: every ACTIVE_AUDIT_STATUSES value plus
 * AWAITING_CHECKLIST_APPROVAL. A run that waits for checklist approval holds the
 * project's slot, so a second active run on the same project is refused.
 *
 * The transition cases run the real `transitionRun` against the real DB, with
 * `@/lib/prisma` pointed at the rolled-back test transaction.
 *
 * A unique violation aborts the Postgres transaction, so every refusal is the
 * LAST statement of its withTx block (which rolls back anyway).
 */
import { describe, expect, it, vi } from "vitest";

import type { AuditRunStatus } from "@/generated/prisma";
import { RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";
import { transitionRun } from "@/lib/audit/run-transitions";

import { withTx, type TxClient } from "./helpers/tx-fixture";

const dbState = vi.hoisted(() => ({ client: null as unknown }));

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

const CTX = { worker: "RunSlotIndexTest" };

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

async function seedProject(tx: TxClient) {
  const user = await tx.user.create({
    data: { email: `run-slot-${crypto.randomUUID()}@example.com` },
  });
  return tx.project.create({
    data: {
      userId: user.id,
      name: `Project ${crypto.randomUUID()}`,
      slug: `project-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-run-slot",
    },
  });
}

function createRun(tx: TxClient, projectId: string, status: AuditRunStatus) {
  return tx.auditRun.create({
    data: { projectId, status, slug: `run-${crypto.randomUUID()}` },
  });
}

async function statusOf(tx: TxClient, id: string) {
  const row = await tx.auditRun.findUniqueOrThrow({ where: { id }, select: { status: true } });
  return row.status;
}

describe("audit_runs_one_active_per_project predicate", () => {
  it("enumerates exactly RUN_SLOT_STATUSES (drift guard)", async () => {
    await withTx(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ indexdef: string }>>`
        SELECT indexdef FROM pg_indexes
        WHERE tablename = 'audit_runs'
          AND indexname = 'audit_runs_one_active_per_project'`;

      expect(rows).toHaveLength(1);
      const indexdef = rows[0].indexdef;
      expect(indexdef).toMatch(/UNIQUE INDEX .* \("projectId"\) WHERE .*"deletedAt" IS NULL/);

      const inPredicate = [...indexdef.matchAll(/'([A-Z_]+)'::"AuditRunStatus"/g)].map(
        (match) => match[1],
      );
      expect(new Set(inPredicate).size).toBe(inPredicate.length);
      expect([...inPredicate].sort()).toEqual([...RUN_SLOT_STATUSES].sort());
    });
  });
});

describe("run slot held by AWAITING_CHECKLIST_APPROVAL", () => {
  it("refuses a second active run on a project with an awaiting run (P2002)", async () => {
    await withTx(async (tx) => {
      const project = await seedProject(tx);
      await createRun(tx, project.id, "AWAITING_CHECKLIST_APPROVAL");

      await expect(createRun(tx, project.id, "PENDING")).rejects.toMatchObject({
        code: "P2002",
      });
    });
  });

  it("refuses a second PREPARING_CHECKLIST run on the same project (P2002)", async () => {
    await withTx(async (tx) => {
      const project = await seedProject(tx);
      await createRun(tx, project.id, "PREPARING_CHECKLIST");

      await expect(createRun(tx, project.id, "PREPARING_CLONE")).rejects.toMatchObject({
        code: "P2002",
      });
    });
  });

  it("frees the slot once the awaiting run is canceled", async () => {
    await withRealTx(async (tx) => {
      const project = await seedProject(tx);
      const awaiting = await createRun(tx, project.id, "AWAITING_CHECKLIST_APPROVAL");

      await expect(transitionRun(awaiting.id, "CANCELED", CTX)).resolves.toBe(true);
      await createRun(tx, project.id, "PENDING");

      await expect(
        tx.auditRun.count({ where: { projectId: project.id, status: "PENDING" } }),
      ).resolves.toBe(1);
    });
  });

  it("does not let a soft-deleted awaiting run block a new run", async () => {
    await withTx(async (tx) => {
      const project = await seedProject(tx);
      const awaiting = await createRun(tx, project.id, "AWAITING_CHECKLIST_APPROVAL");
      await tx.auditRun.update({ where: { id: awaiting.id }, data: { deletedAt: new Date() } });

      await createRun(tx, project.id, "PENDING");

      await expect(
        tx.auditRun.count({ where: { projectId: project.id, deletedAt: null } }),
      ).resolves.toBe(1);
    });
  });
});

describe("transitions through transitionRun (real DB)", () => {
  it("PREPARING_PROMPTS → PREPARING_CHECKLIST → AWAITING_CHECKLIST_APPROVAL → PENDING", async () => {
    await withRealTx(async (tx) => {
      const project = await seedProject(tx);
      const run = await createRun(tx, project.id, "PREPARING_PROMPTS");

      await expect(transitionRun(run.id, "PREPARING_CHECKLIST", CTX)).resolves.toBe(true);
      await expect(transitionRun(run.id, "AWAITING_CHECKLIST_APPROVAL", CTX)).resolves.toBe(
        true,
      );
      await expect(transitionRun(run.id, "PENDING", CTX)).resolves.toBe(true);
      await expect(statusOf(tx, run.id)).resolves.toBe("PENDING");
    });
  });

  it("refuses AWAITING_CHECKLIST_APPROVAL → RUNNING (approval must go through PENDING)", async () => {
    await withRealTx(async (tx) => {
      const project = await seedProject(tx);
      const run = await createRun(tx, project.id, "AWAITING_CHECKLIST_APPROVAL");

      await expect(transitionRun(run.id, "RUNNING", CTX)).resolves.toBe(false);
      await expect(statusOf(tx, run.id)).resolves.toBe("AWAITING_CHECKLIST_APPROVAL");
    });
  });

  it("RUNNING → FAILED with failedPhase CHECKS", async () => {
    await withRealTx(async (tx) => {
      const project = await seedProject(tx);
      const run = await createRun(tx, project.id, "RUNNING");

      await expect(
        transitionRun(run.id, "FAILED", CTX, {
          failedPhase: "CHECKS",
          errorMessage: "checks failed",
        }),
      ).resolves.toBe(true);

      const row = await tx.auditRun.findUniqueOrThrow({
        where: { id: run.id },
        select: { status: true, failedPhase: true },
      });
      expect(row).toEqual({ status: "FAILED", failedPhase: "CHECKS" });
    });
  });

  it("PREPARING_CHECKLIST → FAILED with failedPhase CHECKLIST_COMPILE", async () => {
    await withRealTx(async (tx) => {
      const project = await seedProject(tx);
      const run = await createRun(tx, project.id, "PREPARING_CHECKLIST");

      await expect(
        transitionRun(run.id, "FAILED", CTX, { failedPhase: "CHECKLIST_COMPILE" }),
      ).resolves.toBe(true);
      await expect(statusOf(tx, run.id)).resolves.toBe("FAILED");
    });
  });
});

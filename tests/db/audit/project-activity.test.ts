import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditRunStatus } from "@/generated/prisma";
import type { AuditOneLockState } from "@/lib/audit/audit-one-lock";
import { withTx, type TxClient } from "../helpers/tx-fixture";

/**
 * The project's activity: a run that holds the run slot, or a single-domain
 * re-audit in progress. The run read is a status filter on a real Postgres;
 * the re-audit read is the Redis lock, stubbed here.
 */

const dbState = vi.hoisted(() => ({
  client: null as unknown,
}));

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

const mockReadAuditOneLockStrict = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/audit-one-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/audit-one-lock")>()),
  readAuditOneLockStrict: (...args: unknown[]) => mockReadAuditOneLockStrict(...args),
}));

import { AuditOneLockUnreadableError } from "@/lib/audit/audit-one-lock";
import { RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";
import { readProjectActivity } from "@/lib/audit/project-activity";

async function seedProject(tx: TxClient) {
  const user = await tx.user.create({
    data: { email: `activity-${crypto.randomUUID()}@example.com` },
  });
  return tx.project.create({
    data: {
      userId: user.id,
      name: `Activity ${crypto.randomUUID()}`,
      slug: `activity-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-activity",
      repoStatus: "READY",
    },
  });
}

async function seedRun(
  tx: TxClient,
  projectId: string,
  status: AuditRunStatus,
  extra: { deletedAt?: Date } = {}
) {
  return tx.auditRun.create({
    data: { projectId, slug: `run-${crypto.randomUUID()}`, status, ...extra },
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

beforeEach(() => {
  mockReadAuditOneLockStrict.mockReset().mockResolvedValue({ status: "idle" });
});

describe("readProjectActivity", () => {
  it("the slot statuses include the run waiting for checklist approval", () => {
    expect(RUN_SLOT_STATUSES).toContain("AWAITING_CHECKLIST_APPROVAL");
  });

  it.each<AuditRunStatus>([...RUN_SLOT_STATUSES])(
    "a run in %s holds the slot: activity is the run",
    async (status) => {
      await withTx(async (tx) => {
        dbState.client = tx;
        const project = await seedProject(tx);
        const run = await seedRun(tx, project.id, status);

        await expect(readProjectActivity(project.id)).resolves.toEqual({
          kind: "run",
          auditRunId: run.id,
        });
      });
    }
  );

  it("the caller's own run is not activity", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const project = await seedProject(tx);
      const run = await seedRun(tx, project.id, "PREPARING_CLONE");

      await expect(
        readProjectActivity(project.id, { ownAuditRunId: run.id })
      ).resolves.toBeNull();
    });
  });

  it("a terminal run, a deleted run and another project's run are not activity", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const project = await seedProject(tx);
      const other = await seedProject(tx);
      await seedRun(tx, project.id, "COMPLETED");
      await seedRun(tx, project.id, "CANCELED");
      await seedRun(tx, project.id, "RUNNING", { deletedAt: new Date() });
      await seedRun(tx, other.id, "RUNNING");

      await expect(readProjectActivity(project.id)).resolves.toBeNull();
    });
  });

  it("a re-audit of a COMPLETED run is audit-one activity", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const project = await seedProject(tx);
      const run = await seedRun(tx, project.id, "COMPLETED");
      mockReadAuditOneLockStrict.mockResolvedValue(auditing(run.id));

      await expect(readProjectActivity(project.id)).resolves.toEqual({
        kind: "audit-one",
        auditRunId: run.id,
      });
      expect(mockReadAuditOneLockStrict).toHaveBeenCalledWith(project.id);
    });
  });

  it("the caller's own re-audit reservation is not activity", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const project = await seedProject(tx);
      const run = await seedRun(tx, project.id, "COMPLETED");
      mockReadAuditOneLockStrict.mockResolvedValue(auditing(run.id));

      await expect(
        readProjectActivity(project.id, { ownAuditRunId: run.id })
      ).resolves.toBeNull();
    });
  });

  it("a re-audit with no run named is activity, with an empty run id", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const project = await seedProject(tx);
      mockReadAuditOneLockStrict.mockResolvedValue(auditing(null));

      await expect(
        readProjectActivity(project.id, { ownAuditRunId: "some-run" })
      ).resolves.toEqual({ kind: "audit-one", auditRunId: "" });
    });
  });

  it("a failed re-audit marker is not activity", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const project = await seedProject(tx);
      mockReadAuditOneLockStrict.mockResolvedValue({
        status: "failed",
        domain: "SECURITY",
        error: "boom",
        runId: "run-x",
        startedAt: Date.now(),
        failedAt: Date.now(),
      });

      await expect(readProjectActivity(project.id)).resolves.toBeNull();
    });
  });

  it("an unreadable re-audit lock throws to the caller", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const project = await seedProject(tx);
      mockReadAuditOneLockStrict.mockRejectedValue(
        new AuditOneLockUnreadableError(project.id, new Error("ECONNREFUSED"))
      );

      await expect(readProjectActivity(project.id)).rejects.toBeInstanceOf(
        AuditOneLockUnreadableError
      );
    });
  });
});

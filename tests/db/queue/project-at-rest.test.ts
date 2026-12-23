import { describe, expect, it, vi } from "vitest";
import type { AuditRunStatus } from "@/generated/prisma";
import { withTx, type TxClient } from "../helpers/tx-fixture";

/**
 * A live run of the project owns its index step: its chain or its graph
 * freshness check ends INDEXING. A cancel of an older run must not write READY
 * under it. The guard is a relation filter in the conditional write, so this
 * runs against a real Postgres.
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

// The transaction is isolated from a second connection. Exercise the real
// session fence separately in project-lock.test.ts.
vi.mock("@/lib/queue/project-lock", () => ({
  acquireProjectLock: async () => ({
    held: true, db: dbState.client, signal: new AbortController().signal, release: async () => {},
  }),
}));

// No index job runs or waits in these tests: only the run guard decides.
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ getJobs: async () => [] }),
}));

import { leaveIndexingAtRest } from "@/lib/queue/project-at-rest";

async function seedIndexingProject(tx: TxClient) {
  const user = await tx.user.create({
    data: { email: `at-rest-${crypto.randomUUID()}@example.com` },
  });
  return tx.project.create({
    data: {
      userId: user.id,
      name: `At rest ${crypto.randomUUID()}`,
      slug: `at-rest-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-at-rest",
      repoStatus: "INDEXING",
    },
  });
}

async function seedRun(tx: TxClient, projectId: string, status: AuditRunStatus) {
  return tx.auditRun.create({
    data: { projectId, slug: `run-${crypto.randomUUID()}`, status },
  });
}

async function repoStatus(tx: TxClient, projectId: string) {
  const row = await tx.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { repoStatus: true },
  });
  return row.repoStatus;
}

describe("leaveIndexingAtRest on a real database", () => {
  it("only a canceled run: INDEXING goes back to READY", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const project = await seedIndexingProject(tx);
      await seedRun(tx, project.id, "CANCELED");

      await leaveIndexingAtRest(project.id);

      expect(await repoStatus(tx, project.id)).toBe("READY");
    });
  });

  it.each<AuditRunStatus>(["PREPARING_CLONE", "PREPARING_INDEX", "RUNNING"])(
    "a live run of the project in %s owns the step: INDEXING stays",
    async (status) => {
      await withTx(async (tx) => {
        dbState.client = tx;
        const project = await seedIndexingProject(tx);
        await seedRun(tx, project.id, "CANCELED");
        await seedRun(tx, project.id, status);

        await leaveIndexingAtRest(project.id);

        expect(await repoStatus(tx, project.id)).toBe("INDEXING");
      });
    }
  );

  it("a live run of another project does not hold this one", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const project = await seedIndexingProject(tx);
      const other = await seedIndexingProject(tx);
      await seedRun(tx, other.id, "PREPARING_INDEX");

      await leaveIndexingAtRest(project.id);

      expect(await repoStatus(tx, project.id)).toBe("READY");
      expect(await repoStatus(tx, other.id)).toBe("INDEXING");
    });
  });
});

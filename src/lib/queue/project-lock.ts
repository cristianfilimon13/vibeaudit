import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaClient, type Prisma } from "@/generated/prisma";
import { reserveCheckout, type CheckoutLock } from "./checkout-lock";

export const PROJECT_LOCK_NAMESPACE = 15_002;

export type ProjectLockHandle = {
  signal: AbortSignal;
  release(): Promise<void>;
} & ({ held: true; db: PrismaClient } | { held: false });

export class ProjectLockLostError extends Error {
  constructor() {
    super("The connection protecting the project was lost.");
    this.name = "ProjectLockLostError";
  }
}

/** Only a newly acquired project/checkout owner may recover these markers. */
export async function recoverInterruptedProjectWork(db: Prisma.TransactionClient, projectId: string): Promise<void> {
  // CLONING and GENERATING are only written inside the project lock. Neither
  // is a queued reservation. Holding both locks proves the writer has stopped.
  await db.project.updateMany({
    where: { id: projectId, deletedAt: null, repoStatus: "CLONING" },
    data: { repoStatus: "PENDING" },
  });
  await db.project.updateMany({
    where: { id: projectId, deletedAt: null, promptGenerationStatus: "GENERATING" },
    data: { promptGenerationStatus: "PENDING", promptGenerationError: null },
  });
  // Inline freshness work has no graph queue job to reclaim it after a backend
  // loss. A canceled run's delayed index can be removed before redelivery.
  // Leave live and unlinked manual rows to their queue owners.
  const interrupted = await db.graphIndexRun.updateMany({
    where: {
      projectId,
      status: "INDEXING",
      OR: [{ triggeredBy: "ensure-fresh" }, { auditRun: { status: "CANCELED" } }],
    },
    data: { status: "SKIPPED", completedAt: new Date() },
  });
  if (interrupted.count) {
    await db.project.updateMany({
      where: {
        id: projectId, deletedAt: null, repoStatus: "INDEXING",
        graphIndexRuns: { none: { status: { in: ["PENDING", "INDEXING"] } } },
      },
      data: { repoStatus: "READY", graphIndexError: null },
    });
  }
}

/**
 * Use handle.db for project state writes, including transactions that record
 * failure. It can only run SQL on the backend that took the lock. A reconnect
 * would create an unfenced writer, so reject a second connection even if the
 * loss happened in the middle of a Prisma transaction.
 */
export async function acquireProjectLock(projectId: string): Promise<ProjectLockHandle> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL environment variable is required");
  const controller = new AbortController();
  let connected = false;
  let closed = false;
  const lost = () => {
    if (!closed) controller.abort(new ProjectLockLostError());
  };
  const pool = new Pool({
    connectionString,
    max: 1,
    idleTimeoutMillis: 0,
    onConnect(client) {
      if (connected || closed) throw new ProjectLockLostError();
      connected = true;
      client.once("error", lost);
      client.once("end", lost);
    },
  });
  pool.on("error", lost);
  const db = new PrismaClient({ adapter: new PrismaPg(pool) });
  let file: CheckoutLock | null = null;
  async function release() {
    if (closed) return;
    closed = true;
    try {
      await db.$disconnect();
    } finally {
      try {
        // Ending the session also drops the advisory lock.
        await pool.end();
      } finally {
        file?.close();
      }
    }
  }

  try {
    const result = await pool.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked",
      [PROJECT_LOCK_NAMESPACE, projectId]
    );
    if (result.rows[0]?.locked) file = await reserveCheckout(projectId);
    controller.signal.throwIfAborted();
    if (!file) {
      await release();
      return { held: false, signal: controller.signal, release };
    }
    await db.$transaction((tx) => recoverInterruptedProjectWork(tx, projectId));
    controller.signal.throwIfAborted();
    return { held: true, signal: controller.signal, db, release };
  } catch (error) {
    await release();
    throw error;
  }
}

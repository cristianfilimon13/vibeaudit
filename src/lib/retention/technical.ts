import { rm, stat } from "node:fs/promises";
import { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { RETENTION_INTERVAL_MS } from "@/lib/watchdog-constants";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import { RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";
import { getGraphStoreDir } from "@/lib/audit/graph/paths";
import { discardCloneTemps } from "@/lib/github/ensure-safe-clone";
import {
  removeLocalClone,
  clearProjectCloneMarkers,
} from "@/lib/github/repo-manager";
import { getFsWorkingCopyPath } from "@/lib/repo/fs-working-copy";
import { isGithubRepoType } from "@/lib/schemas/project";

// Technical-artifact retention sweeps. These run on the shared `retention` job
// harness (registered in src/lib/retention/index.ts). They sweep size-driven
// artifacts ONLY — no PII/business-window rows (those belong to the data-retention
// sweeps), so no table is swept by both branches.

const DAY_MS = 24 * 60 * 60 * 1000;
const TOOL_CALLS_RETENTION_DAYS = 90;
const WEBHOOK_RETENTION_DAYS = 30;
const CLONE_IDLE_DAYS = 14;
const SWEEP_PROJECT_BATCH = 1000;

/**
 * Null out `AuditResult.toolCallsJson` (large tool-trace blob) older than 90 days.
 * The report content (markdown, findings) is untouched — only the debug trace is
 * dropped. Returns the number of rows updated.
 */
export async function sweepToolCallsJson(now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - TOOL_CALLS_RETENTION_DAYS * DAY_MS);
  const { count } = await prisma.auditResult.updateMany({
    // Json column: filter rows that aren't SQL NULL and set them to SQL NULL
    // (Prisma.DbNull), not the JSON `null` value.
    where: { createdAt: { lt: cutoff }, toolCallsJson: { not: Prisma.DbNull } },
    data: { toolCallsJson: Prisma.DbNull },
  });
  return count;
}

/**
 * Delete `webhook_deliveries` rows older than 30 days. Only used for webhook
 * idempotency (`X-GitHub-Delivery`), which is irrelevant once the delivery is far
 * in the past. Uses the `@@index([receivedAt])`. Returns rows deleted.
 */
export async function sweepWebhookDeliveries(now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - WEBHOOK_RETENTION_DAYS * DAY_MS);
  const { count } = await prisma.webhookDelivery.deleteMany({
    where: { receivedAt: { lt: cutoff } },
  });
  return count;
}

/**
 * Remove managed copies after project deletion or an idle window, once
 * the project has no run in its slot. Deleted projects may have copies
 * of both source types. GitHub projects lose their clone and markers. Filesystem
 * projects lose their working copy at `getFsWorkingCopyPath(id)` —
 * never their `repoPath`, which is the user's own source. Both lose their code
 * graph store at `getGraphStoreDir(id)`. The next run rebuilds the copy and
 * indexes the graph in full. Returns the number of clone directories removed.
 */
export async function sweepCloneDirs(now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - CLONE_IDLE_DAYS * DAY_MS);

  const eligible = {
    auditRuns: { none: { deletedAt: null, status: { in: [...RUN_SLOT_STATUSES] } } },
    OR: [
      { deletedAt: { not: null } },
      {
        auditRuns: {
          some: { deletedAt: null },
          none: { deletedAt: null, updatedAt: { gte: cutoff } },
        },
      },
    ],
  } satisfies Prisma.ProjectWhereInput;
  // A cleaned project (especially a deleted one) can stay eligible forever.
  // Rotate the bounded page on the scheduler's clock, even across restarts.
  const count = await prisma.project.count({ where: eligible });
  const pages = Math.max(1, Math.ceil(count / SWEEP_PROJECT_BATCH));
  const page = Math.floor(now.getTime() / RETENTION_INTERVAL_MS) % pages;
  const projects = await prisma.project.findMany({
    where: eligible,
    select: { id: true },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    skip: page * SWEEP_PROJECT_BATCH,
    take: SWEEP_PROJECT_BATCH,
  });

  if (count > SWEEP_PROJECT_BATCH) {
    log.warn("[Retention] Clone-dir sweep hit its per-tick project cap", {
      cap: SWEEP_PROJECT_BATCH,
      count,
      page,
    });
  }

  let removed = 0;
  let storesNotRemoved = 0;
  for (const { id } of projects) {
    const lock = await acquireProjectLock(id);
    try {
      if (!lock.held) {
        log.info("clone_sweep_skipped", { projectId: id, reason: "lock_busy" });
        continue;
      }

      // A new run can have claimed the slot since the batch read. Its
      // admission and all users of the working tree share this lock.
      const project = await prisma.project.findFirst({
        where: { id, ...eligible },
        select: { repoType: true, deletedAt: true },
      });
      if (!project) continue;

      if (project.deletedAt || isGithubRepoType(project.repoType)) {
        lock.signal.throwIfAborted();
        if (await removeLocalClone(id)) removed += 1;
        lock.signal.throwIfAborted();
        await clearProjectCloneMarkers(id);
      }
      if (project.deletedAt || !isGithubRepoType(project.repoType)) {
        lock.signal.throwIfAborted();
        if (await removeFsWorkingCopy(id)) removed += 1;
      }
      lock.signal.throwIfAborted();
      if (!(await removeGraphStore(id))) storesNotRemoved += 1;
    } finally {
      await lock.release();
    }
  }

  if (removed > 0) {
    log.info("[Retention] Removed idle clone directories", { removed });
  }
  if (storesNotRemoved > 0) {
    log.warn("[Retention] Graph stores left on disk, retried on the next sweep", {
      count: storesNotRemoved,
    });
  }
  return removed;
}

/** Delete a filesystem project's working copy. Returns whether a dir existed. */
async function removeFsWorkingCopy(projectId: string): Promise<boolean> {
  const target = getFsWorkingCopyPath(projectId);
  await discardCloneTemps(projectId, "filesystem");
  try {
    await stat(target);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return false;
    throw error;
  }
  await rm(target, { recursive: true, force: true });
  log.info("[Retention] Removed filesystem working copy", { projectId });
  return true;
}

/**
 * Delete a project's code graph store. Returns false when the delete failed: the
 * failure is logged and the sweep goes on with the next project, because a
 * store left on disk costs space only, and the next sweep retries it. A store
 * that does not exist counts as removed.
 */
async function removeGraphStore(projectId: string): Promise<boolean> {
  try {
    await rm(getGraphStoreDir(projectId), { recursive: true, force: true });
    return true;
  } catch (error) {
    log.warn("[Retention] Failed to remove graph store", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

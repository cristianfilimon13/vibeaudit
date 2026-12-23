import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import { ACTIVE_AUDIT_STATUSES } from "@/lib/audit/run-statuses";
import { withProjectOwner } from "./project-work";

import { getGraphIndexQueue } from "./graph-index-queue";
import { isTrustedJob } from "./signing";

// Every state in which a graph-index job still runs or will run.
// BullMQ 6 keeps waiting jobs in the wait list when the queue is paused.
const INDEX_STEP_STATES = ["active", "waiting", "delayed", "prioritized"] as const;

/**
 * The progress a graph-index job writes when its entry transition is refused.
 * The job ends without indexing, so it owns no index step, even while BullMQ
 * still lists it as active.
 */
export const REFUSED_INDEX_ENTRY = { indexStep: "refused" } as const;

function isRefusedIndexEntry(progress: unknown): boolean {
  return (
    typeof progress === "object" &&
    progress !== null &&
    (progress as { indexStep?: unknown }).indexStep === REFUSED_INDEX_ENTRY.indexStep
  );
}

/**
 * An index step that stops on a cancel leaves the project at rest: INDEXING
 * goes back to READY, and `derivePhase` derives the index phase again on the
 * next run. The write is conditional, so a project that already left INDEXING
 * keeps its status.
 *
 * Three paths end an index step this way: the clone worker that sees the
 * cancel after it set INDEXING, the graph-index worker whose entry transition
 * is refused, and the cancel sweep that removes the queued index job.
 *
 * Only the last owner of the step writes READY. INDEXING is the project's index
 * lock (the graph freshness check and the graph retry route read it), so a
 * READY written under a live indexer would let a second one start. Two owners
 * keep it:
 * - another graph-index job of the project, running or queued: it ends INDEXING
 *   itself when it finishes, or when its own entry transition is refused;
 * - a live run of the project: its chain or its graph freshness check ends it.
 * The caller's own job does not count (`exceptJobId`), and neither does a job
 * marked `REFUSED_INDEX_ENTRY`. A refused job writes that mark before it calls
 * this function: when two refused jobs of the project are active at once, the
 * second to read the queue sees the first one's mark, so one of them always
 * writes READY. A queue that cannot be read throws, and INDEXING stays.
 *
 * Job data counts only after the signature verifies, or with enforcement off:
 * a job that is not trusted (a bad signature with enforcement on) names no
 * project, so it owns no step.
 */
export async function leaveIndexingAtRest(
  projectId: string,
  options: { exceptJobId?: string } = {}
): Promise<void> {
  return withProjectOwner(projectId, () => undefined, async ({ db: prisma }) => {
    const jobs = await withTimeout(getGraphIndexQueue().getJobs([...INDEX_STEP_STATES]), REDIS_TIMEOUT_MS);
    const anotherStep = jobs.some(
      (job) =>
        job?.data?.projectId === projectId &&
        job.id !== options.exceptJobId &&
        !isRefusedIndexEntry(job.progress) &&
        isTrustedJob(job)
    );
    if (anotherStep) return;

    await prisma.project.updateMany({
      where: {
        id: projectId,
        repoStatus: "INDEXING",
        auditRuns: { none: { deletedAt: null, status: { in: [...ACTIVE_AUDIT_STATUSES] } } },
      },
      data: { repoStatus: "READY" },
    });
  });
}

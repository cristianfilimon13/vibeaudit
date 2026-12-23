import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import { validateEnv } from "@/lib/env";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { readProjectActivity } from "@/lib/audit/project-activity";
import { withProjectOwner } from "@/lib/queue/project-work";
import { NextResponse } from "next/server";

import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import {
  conflict,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { getGraphIndexQueue } from "@/lib/queue/graph-index-queue";
import { enqueueProjectJob } from "@/lib/queue/signing";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const session = await getAuthSession();
  if (!session) return unauthorized();

  const limited = await enforceUserRateLimit(session.user.id, "repo-clone", {
    windowMs: 60_000,
    maxRequests: validateEnv().RATE_LIMIT_CLONE_PER_MIN,
  });
  if (limited) return limited;

  const { id } = await params;

  try {
    const owned = await prisma.project.findFirst({
      where: { id, userId: session.user.id, deletedAt: null },
      select: { id: true },
    });
    if (!owned) return notFound("Project");

    return await withProjectOwner(id, () => conflict("audit_in_progress"), async ({ db }) => {
      const activity = await readProjectActivity(id);
      if (activity) return conflict("audit_in_progress", { auditRunId: activity.auditRunId });

      const scope = { id, userId: session.user.id, deletedAt: null };
      const project = await db.project.findFirst({
        where: scope,
        select: { repoStatus: true, graphIndexError: true },
      });
      if (!project) return notFound("Project");
      if (project.repoStatus === "INDEXING") {
        return conflict("Graph indexing already in progress", { canRetry: false });
      }
      if (project.repoStatus !== "FAILED" && project.graphIndexError === null) {
        return conflict("No prior graph failure to retry", { canRetry: false });
      }

      const queue = getGraphIndexQueue();
      const pending = { projectId: id, project: scope, status: "PENDING" as const, triggeredBy: "manual-retry" };
      const closePending = (runId: string) => db.graphIndexRun.updateMany({
        where: { ...pending, id: runId },
        data: { status: "FAILED", completedAt: new Date(), errorMessage: "Graph indexing could not start." },
      });
      // Admission holds the project through enqueue. Only a previous request
      // which died before handing off can have a pending row without a job.
      const previous = await db.graphIndexRun.findFirst({
        where: pending, orderBy: { createdAt: "desc" }, select: { id: true },
      });
      if (previous) {
        const job = await withTimeout(queue.getJob(`graph-retry-${previous.id}`), REDIS_TIMEOUT_MS);
        const state = job ? await withTimeout(job.getState(), REDIS_TIMEOUT_MS) : undefined;
        if (job && state !== "failed" && state !== "completed") {
          return conflict("Graph indexing already in progress", { canRetry: false });
        }
        await closePending(previous.id);
      }
      const run = await db.graphIndexRun.create({
        data: {
          project: { connect: scope },
          status: "PENDING",
          triggeredBy: "manual-retry",
        },
        select: { id: true },
      });

      try {
        await enqueueProjectJob(queue, "graph-index", {
          projectId: id,
          triggeredBy: "manual-retry",
          graphIndexRunId: run.id,
        }, { jobId: `graph-retry-${run.id}` });
      } catch (error) {
        await closePending(run.id);
        throw error;
      }

      log.info("[GraphRetry] enqueued", { projectId: id, userId: session.user.id });

      return success({ graphRunId: run.id });
    });
  } catch (error) {
    return serverError(error, "graph-retry");
  }
}

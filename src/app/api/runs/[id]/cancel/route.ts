import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  conflict,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { isTerminalStatus } from "@/lib/audit/run-statuses";
import { publicFailureNote } from "@/lib/audit/failure-text";
import { transitionRun } from "@/lib/audit/run-transitions";
import { removeQueuedJobsForRun } from "@/lib/queue/run-jobs";
import { log } from "@/lib/logger";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id } = await context.params;

    const run = await prisma.auditRun.findFirst({
      where: {
        id,
        project: { userId: session.user.id, deletedAt: null },
        deletedAt: null,
      },
      select: { id: true, projectId: true, status: true },
    });

    if (!run) return notFound("Audit run");

    if (isTerminalStatus(run.status)) {
      return conflict("run_already_terminal", { status: run.status });
    }

    // Close the cancel race. The check above is a fast 409 for the common
    // already-terminal case, but the run can still reach a terminal state between
    // that read and this write. transitionRun performs the cancel as a conditional
    // update guarded on non-terminal source states (CANCELED's valid-from is every
    // active status), so a run that finished in the meantime yields 0 rows → fail
    // closed, never flipping COMPLETED → CANCELED.
    const canceled = await transitionRun(
      run.id,
      "CANCELED",
      { worker: "CancelRoute" },
      {
        canceledAt: new Date(),
        canceledBy: session.user.id,
        errorMessage: publicFailureNote("Canceled by user"),
        completedAt: new Date(),
      }
    );

    if (!canceled) {
      const current = await prisma.auditRun.findUnique({
        where: { id: run.id },
        select: { status: true },
      });
      return conflict("run_already_terminal", { status: current?.status ?? null });
    }

    // A delayed retry may be the last owner able to clear an interrupted
    // step. Give the sweep the authenticated project ID even for audit jobs,
    // whose signed payload only names the run.
    await removeQueuedJobsForRun(run.id, run.projectId);

    const updated = await prisma.auditRun.findUnique({
      where: { id: run.id },
      select: {
        id: true,
        status: true,
        canceledAt: true,
        canceledBy: true,
      },
    });

    log.info("[AuditRuns] Canceled", {
      action: "cancel",
      entity: "auditRun",
      userId: session.user.id,
      runId: run.id,
      previousStatus: run.status,
    });

    return success({ ok: true, run: updated });
  } catch (error) {
    return serverError(error, "POST /api/runs/[id]/cancel");
  }
}

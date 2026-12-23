import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  success,
  unauthorized,
  notFound,
  conflict,
  serverError,
} from "@/lib/api/helpers";
import { isTerminalStatus } from "@/lib/audit/run-statuses";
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
      select: { id: true, status: true },
    });

    if (!run) return notFound("Audit run");

    // Never re-open a terminal run in place: flipping FAILED/COMPLETED → PENDING
    // on the same row would mutate a terminal state, corrupt lineage, and skip
    // BYOK re-validation. Instead, hard-reject and instruct the client to start
    // a *fresh* run: comparative if the prior run COMPLETED, standalone otherwise.
    //
    // The fresh launch goes through POST /api/projects/[id]/runs, which is the
    // single launch seam (resolveLaunchGate) and re-validates BYOK entitlement +
    // key presence + cap there — so the user's key being revoked since the
    // original run is caught at the real launch, not silently re-used here.
    // Continue therefore launches nothing; auto-forking would violate
    // explain-the-surprise, so the new-run intent stays explicit on the client.
    if (isTerminalStatus(run.status)) {
      log.info("[AuditRuns] Continue rejected — run already terminal", {
        action: "continue",
        entity: "auditRun",
        userId: session.user.id,
        runId: run.id,
        status: run.status,
      });
      return conflict(
        "This run has already completed. Start a new run to audit again.",
        {
          status: run.status,
          hint: run.status === "COMPLETED" ? "comparative" : "new",
        }
      );
    }

    // Non-terminal: the run is still active and the worker/watchdog owns advancing
    // it. Continue is a no-op here — return the existing run id (idempotent) rather
    // than enqueuing a duplicate job or mutating the status out from under the worker.
    log.info("[AuditRuns] Continue no-op — run still active", {
      action: "continue",
      entity: "auditRun",
      userId: session.user.id,
      runId: run.id,
      status: run.status,
    });
    return success({ runId: run.id, status: run.status, reason: "already_active" }, 202);
  } catch (error) {
    return serverError(error, "POST /api/runs/[id]/continue");
  }
}

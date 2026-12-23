import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";

/**
 * Returns true if the audit run has been canceled. Single source of truth —
 * previously duplicated verbatim in the repo-clone, graph-index, and
 * prompt-generation workers. `source` only labels the log line.
 */
export async function isRunCanceled(
  auditRunId: string | undefined,
  source = "Worker"
): Promise<boolean> {
  if (!auditRunId) return false;
  const run = await prisma.auditRun.findUnique({
    where: { id: auditRunId },
    select: { status: true },
  });
  if (run?.status === "CANCELED") {
    log.info(`[${source}] Run canceled — skipping handoff`, { auditRunId });
    return true;
  }
  return false;
}

import { Queue, type Job, type JobsOptions } from "bullmq";
import { getRedisConnection } from "./client";
import { SourceDisconnectedError } from "@/lib/github/credentials";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import { signJobData } from "./signing";
import { getRequestId } from "@/lib/request-context";
import type { AuditDomain } from "@/generated/prisma";
import type { KeySource } from "@/lib/audit/backend";

export interface AuditJobData {
  auditRunId: string;
  continueRun?: boolean;
  // Correlation id bridged across the process boundary (web → worker). The worker
  // re-establishes the log context from it at job start. Stamped from the ambient
  // request context at enqueue time when not supplied explicitly.
  requestId?: string;
  // Durable single-domain re-audit (audit-one). When `singleDomain` is set
  // the worker runs just that domain via runSingleDomain instead of a full runAudit,
  // and owns the audit-one Redis lock the job was launched under (renew/release/fail).
  // This replaces the old fire-and-forget call inside the Next.js web process, which
  // was silently orphaned if the web process restarted mid-LLM-call.
  singleDomain?: AuditDomain;
  engine?: string | null;
  engineModel?: string | null;
  /** Payer approved by audit-one. Credentials stay out of the queue. */
  keySource?: KeySource;
  auditOneLockToken?: string;
  auditOneUserId?: string;
}

let auditQueue: Queue<AuditJobData> | null = null;

class GuardedAuditQueue extends Queue<AuditJobData> {
  async add(
    name: string,
    data: AuditJobData,
    opts?: JobsOptions
  ): Promise<Job<AuditJobData>> {
    const run = await prisma.auditRun.findUnique({
      where: { id: data.auditRunId },
      select: {
        project: {
          select: {
            id: true,
            disconnectedAt: true,
          },
        },
      },
    });

    if (run?.project.disconnectedAt) {
      log.warn("[AuditQueue] Refusing disconnected project audit enqueue", {
        auditRunId: data.auditRunId,
        projectId: run.project.id,
      });
      throw new SourceDisconnectedError(run.project.id, "source_disconnected");
    }

    // Propagate the ambient correlation id (set when enqueued inside a request or
    // worker job scope) so it survives the queue hop without every call site
    // passing it explicitly. An explicit `data.requestId` wins.
    const withContext: AuditJobData = {
      ...data,
      requestId: data.requestId ?? getRequestId(),
    };
    return super.add(name, signJobData(this.name, name, withContext), opts);
  }
}

export function getAuditQueue(): Queue<AuditJobData> {
  if (!auditQueue) {
    auditQueue = new GuardedAuditQueue("audit-runs", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        attempts: 1,
        backoff: {
          type: "exponential",
          delay: 5000,
        },
        removeOnComplete: { count: 100 },
        // Keep dead-lettered jobs for inspection (DLQ depth)
        removeOnFail: { count: 200 },
      },
    });
  }
  return auditQueue;
}

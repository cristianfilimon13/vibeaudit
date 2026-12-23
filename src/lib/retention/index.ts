import { log } from "@/lib/logger";
import { drainUsageDlq } from "@/lib/usage/dlq";

import {
  sweepCloneDirs,
  sweepToolCallsJson,
  sweepWebhookDeliveries,
} from "./technical";

export interface RetentionSweepResult {
  technical: number;
  usageDlqDrained: number;
}

/**
 * A retention sweep removes (soft- or hard-deletes) rows past their window and
 * returns the number of rows it acted on. The technical-artifact sweeps (clone
 * dirs, toolCallsJson, webhook_deliveries) register through this hook so they
 * share the single `retention` repeating job.
 */
export type RetentionSweep = (now: Date) => Promise<number>;

const technicalSweeps: RetentionSweep[] = [];

/**
 * Hook point for technical sweeps. They register here at module-load time
 * (e.g. from `src/lib/retention/technical.ts`) and run in `runRetentionSweeps`.
 */
export function registerTechnicalSweep(sweep: RetentionSweep): void {
  technicalSweeps.push(sweep);
}

/**
 * Run every retention sweep for one tick of the `retention` job: the registered
 * technical sweeps, then the usage DLQ drain. A single sweep throwing
 * must not abort the others — each is isolated so one bad table can't block the
 * rest of the policy.
 */
export async function runRetentionSweeps(
  now: Date = new Date()
): Promise<RetentionSweepResult> {
  let technical = 0;
  for (const sweep of technicalSweeps) {
    technical += await runSweep("technical", () => sweep(now));
  }

  // Drain any parked ledger writes back into api_usage on the same tick.
  const usageDlqDrained = await runSweep("usageDlq", async () => {
    const { drained } = await drainUsageDlq();
    return drained;
  });

  log.info("[Retention] Sweep complete", {
    technical,
    usageDlqDrained,
  });

  return { technical, usageDlqDrained };
}

async function runSweep(
  label: string,
  sweep: () => Promise<number>
): Promise<number> {
  try {
    return await sweep();
  } catch (error) {
    log.error("[Retention] Sweep failed", {
      sweep: label,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

// Technical-artifact sweeps (size-driven), registered at module load to run
// in the shared `retention` job. Each owns a distinct table/artifact.
registerTechnicalSweep(sweepToolCallsJson);
registerTechnicalSweep(sweepWebhookDeliveries);
registerTechnicalSweep(sweepCloneDirs);

/**
 * The rescan sends its findings to the model in batches of this size, one model
 * call per batch. The call cap (`AUDIT_RECONCILE_RESCAN_MAX_CALLS`) and the
 * pre-flight cost estimates count calls with this number.
 */
export const RESCAN_BATCH_SIZE = 10;

/** The number of model calls a rescan of `findingCount` findings makes. */
export function rescanCallCount(findingCount: number): number {
  return Math.ceil(findingCount / RESCAN_BATCH_SIZE);
}

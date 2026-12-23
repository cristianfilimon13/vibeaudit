/** One model turn runs at most this many tool calls. The rest are refused. */
export const MAX_TOOL_CALLS_PER_TURN = 16;

/** How many tool calls of one turn run at the same time. */
export const TOOL_CALL_CONCURRENCY = 4;

export const TOO_MANY_TOOL_CALLS_MESSAGE = "too many tool calls in one turn";

/**
 * Runs the tool calls of one model turn within the two limits above. The model
 * reads the audited repository, so the repository can steer how many calls it
 * asks for.
 *
 * Every call gets exactly one result, in the order of `calls`: the provider
 * rejects the next request when a tool call has no answer.
 */
export async function runBoundedToolCalls<T, R>(
  calls: T[],
  run: (call: T) => Promise<R>,
  refuse: (call: T) => R,
  checkActive: () => void
): Promise<R[]> {
  const admitted = calls.slice(0, MAX_TOOL_CALLS_PER_TURN);
  const results = new Array<R>(admitted.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < admitted.length) {
      checkActive();
      const index = next;
      next += 1;
      results[index] = await run(admitted[index]);
    }
  }

  // Let already running tools settle before the caller can reuse the repo.
  const workers = await Promise.allSettled(Array.from({ length: TOOL_CALL_CONCURRENCY }, worker));
  // A stop snapshots partial usage. Rebuild it after every in-flight call
  // recorded its outcome, before propagating any earlier worker error.
  checkActive();
  for (const result of workers) {
    if (result.status === "rejected") throw result.reason;
  }

  const refused = calls.slice(MAX_TOOL_CALLS_PER_TURN).map((call) => refuse(call));
  return [...results, ...refused];
}

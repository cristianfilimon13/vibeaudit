/**
 * Run an async `worker` over `items` with at most `concurrency` in flight at once.
 *
 * A fixed set of `concurrency` runners pull from a shared index, so the (i+1)-th
 * item starts only when a runner frees up — wall-clock is the slowest chain, not
 * the sum. Workers are invoked in index order but may complete out of order; the
 * caller's `worker` owns any shared state it mutates (JS is single-threaded, so
 * increments between awaits don't tear). A worker that wants to stop early should
 * check its own abort flag and return — pending items still get invoked, so the
 * flag must be re-checked at the top of `worker`.
 *
 * A failure stops new assignments. Drain in-flight workers before reporting
 * the first error so the caller can safely release its checkout.
 *
 * @param items        Items to process.
 * @param concurrency  Max concurrent workers (clamped to >= 1).
 * @param worker       Async callback invoked once per item with its index.
 */
export async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let next = 0;
  let failure: { error: unknown } | undefined;

  async function runner(): Promise<void> {
    while (!failure) {
      const index = next++;
      if (index >= items.length) return;
      try {
        await worker(items[index], index);
      } catch (error) {
        failure ??= { error };
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runner()));
  if (failure) throw failure.error;
}

/**
 * Stops waiting for `promise` when `signal` aborts: rejects with the signal's
 * reason. The work behind `promise` goes on, and its result is dropped.
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([aborted, promise]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

import { computeLineageKey, type LineageKeyInput } from "./key";

/** Minimal shape a finding must expose to participate in lineage matching. */
export type LineageMatchable = LineageKeyInput;

/** A lineage key that resolved on both the fresh and previous side. */
export interface LineageMatchGroup<F, P> {
  lineageKey: string;
  fresh: F[];
  previous: P[];
}

export interface DeterministicMatchResult<F, P> {
  /** Keys present on BOTH sides (carry-over / re-emitted candidates). */
  matched: LineageMatchGroup<F, P>[];
  /** Fresh findings whose key has no previous counterpart (semantic / NEW candidates). */
  residualFresh: F[];
  /** Previous findings whose key was not re-emitted by the fresh scan. */
  residualPrev: P[];
}

function groupByKey<T extends LineageMatchable>(items: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = computeLineageKey(item);
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/**
 * Partition fresh vs previous findings by deterministic lineage key.
 *
 * - `matched`: keys appearing on both sides (each carries every fresh + previous
 *   finding that shares the key, so reconcile can hide fresh duplicates).
 * - `residualFresh` / `residualPrev`: the unmatched remainders, fed to the
 *   semantic matcher and ultimately classified NEW / RESOLVED.
 */
export function matchDeterministic<F extends LineageMatchable, P extends LineageMatchable>(
  freshFindings: F[],
  prevFindings: P[]
): DeterministicMatchResult<F, P> {
  const freshGroups = groupByKey(freshFindings);
  const prevGroups = groupByKey(prevFindings);

  const matched: LineageMatchGroup<F, P>[] = [];
  const residualFresh: F[] = [];
  const residualPrev: P[] = [];

  for (const [key, fresh] of freshGroups) {
    const previous = prevGroups.get(key);
    if (previous && previous.length > 0) {
      matched.push({ lineageKey: key, fresh, previous });
    } else {
      residualFresh.push(...fresh);
    }
  }

  for (const [key, previous] of prevGroups) {
    if (!freshGroups.has(key)) {
      residualPrev.push(...previous);
    }
  }

  return { matched, residualFresh, residualPrev };
}

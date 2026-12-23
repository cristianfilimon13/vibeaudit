import type { DomainFindingLabel } from "./compare-types";
import type { DomainMatchPair } from "./types";

interface LabelChainResult {
  id: string;
  createdAt: Date;
}

/**
 * Labels each live finding of a re-audited domain: NEW when the result the
 * re-audit replaced had no matching finding, STILL_THERE with the date of the
 * oldest result that had it.
 *
 * `results` holds the live result, then the results it replaced, newest first.
 * `links[i]` holds the usable pairs of the match results[i + 1] → results[i],
 * or null when that match cannot be read (missing, pending, failed, stale).
 * A null first link gives no labels: nothing tells New from Still there. A
 * null later link stops the walk with `orEarlier`, and so does the end of a
 * history that was cut.
 */
export function buildDomainFindingLabels({
  results,
  links,
  liveFindingIds,
  truncated,
}: {
  results: LabelChainResult[];
  links: (DomainMatchPair[] | null)[];
  liveFindingIds: string[];
  truncated: boolean;
}): Record<string, DomainFindingLabel> {
  if (results.length < 2 || !links[0]) return {};

  const olderByNewer = links.map((pairs) => (pairs ? indexByNewer(pairs) : null));
  const labels: Record<string, DomainFindingLabel> = {};
  for (const findingId of liveFindingIds) {
    labels[findingId] = labelOf(findingId, results, olderByNewer, truncated);
  }
  return labels;
}

function indexByNewer(pairs: DomainMatchPair[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const { olderFindingId, newerFindingId } of pairs) {
    const older = index.get(newerFindingId);
    if (older) older.push(olderFindingId);
    else index.set(newerFindingId, [olderFindingId]);
  }
  return index;
}

function stillThere(result: LabelChainResult, orEarlier: boolean): DomainFindingLabel {
  return { kind: "STILL_THERE", since: result.createdAt.toISOString(), orEarlier };
}

function labelOf(
  findingId: string,
  results: LabelChainResult[],
  olderByNewer: (Map<string, string[]> | null)[],
  truncated: boolean,
): DomainFindingLabel {
  // The findings of results[step] that are the same issue as the live finding.
  let ids = [findingId];
  for (let step = 0; step < results.length - 1; step += 1) {
    const link = olderByNewer[step];
    if (!link) return stillThere(results[step], true);
    const older = [...new Set(ids.flatMap((id) => link.get(id) ?? []))];
    if (older.length === 0) return step === 0 ? { kind: "NEW" } : stillThere(results[step], false);
    ids = older;
  }
  return stillThere(results[results.length - 1], truncated);
}

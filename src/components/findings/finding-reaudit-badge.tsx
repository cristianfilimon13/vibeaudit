import { NewFindingBadge } from "@/components/findings/finding-tier-badge";
import { Badge } from "@/components/ui/badge";

/**
 * How a single-domain re-audit relates a finding to the audits of the domain
 * before it. `since` is a display date; `orEarlier` says the chain of stored
 * matches stops there, so the finding may be older.
 */
export type FindingReauditLabel =
  | { kind: "new" }
  | { kind: "still-there"; since: string; orEarlier: boolean };

export function FindingReauditBadge({ label }: { label?: FindingReauditLabel | null }) {
  if (!label) return null;
  if (label.kind === "new") return <NewFindingBadge />;

  return (
    // ink-600, not the muted foreground: the open row header's ink-50 takes
    // the muted grey below 4.5:1. max-w-full + truncate: on a narrow row the
    // text ends in "…" inside its column instead of pushing past it.
    <Badge
      variant="outline"
      className="max-w-full text-[11px] font-normal text-ink-600 dark:text-muted-foreground"
    >
      <span className="truncate">
        {`Still there since ${label.since}${label.orEarlier ? " or earlier" : ""}`}
      </span>
    </Badge>
  );
}

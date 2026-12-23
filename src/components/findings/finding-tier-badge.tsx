import { Badge } from "@/components/ui/badge";
import {
  isNewFinding,
  resolvedFixedTag,
  type FindingTierInput,
} from "@/lib/findings/tiers";

export function FindingTierBadge(finding: FindingTierInput) {
  const tag = resolvedFixedTag(finding);
  if (tag) {
    return (
      <Badge
        variant="outline"
        className="border-grade-a/20 bg-grade-a/10 text-[11px] font-normal text-grade-a"
      >
        {tag}
      </Badge>
    );
  }

  if (isNewFinding(finding)) return <NewFindingBadge />;

  return null;
}

/** "✨ New": a comparative run's new finding, or a re-audit's (FindingReauditBadge). */
export function NewFindingBadge() {
  return (
    <Badge
      variant="outline"
      className="border-blue-300 bg-blue-50 text-[11px] font-normal text-blue-700 dark:border-blue-700 dark:bg-blue-950 dark:text-blue-300"
    >
      ✨ New
    </Badge>
  );
}

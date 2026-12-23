import { Clock } from "lucide-react";
import { Badge } from "@/components/ui/badge";

/**
 * Lineage age badge for comparative reports: "since 22 May 2026 · in 5 audits".
 * Reads the denormalized `firstSeenAt` + `occurrenceCount` snapshot on a finding,
 * so it reflects the issue's age as of the run being viewed. Renders nothing when
 * lineage data is absent (non-comparative findings).
 */
export function FindingAgeBadge({
  firstSeenAt,
  occurrenceCount,
}: {
  firstSeenAt?: string | null;
  occurrenceCount?: number | null;
}) {
  const parts: string[] = [];
  if (firstSeenAt) {
    const date = new Date(firstSeenAt);
    if (!Number.isNaN(date.getTime())) {
      parts.push(
        `since ${date.toLocaleDateString(undefined, {
          day: "numeric",
          month: "short",
          year: "numeric",
        })}`
      );
    }
  }
  if (occurrenceCount && occurrenceCount > 1) {
    parts.push(`in ${occurrenceCount} audits`);
  }
  if (parts.length === 0) return null;

  return (
    <Badge variant="outline" className="gap-1 text-[11px] font-normal text-muted-foreground">
      <Clock className="h-3 w-3" />
      {parts.join(" · ")}
    </Badge>
  );
}

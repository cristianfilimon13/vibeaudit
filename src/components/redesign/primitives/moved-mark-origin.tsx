import { History } from "lucide-react";
import type { MarkOrigin } from "@/lib/findings/mark-origin";

const resultDateFormat = new Intl.DateTimeFormat("en-NZ", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export function formatResultDate(date: string) {
  return resultDateFormat.format(new Date(date));
}

export function MovedMarkOrigin({ origin }: { origin: MarkOrigin }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] leading-[1.35]">
      <span className="rounded-[4px] border border-border bg-muted px-1.5 py-0.5 text-[10.5px] text-foreground">
        {origin.status === "ACCEPTED_RISK" ? "Accepted risk" : "False positive"}
      </span>
      <span className="flex min-w-0 items-start gap-1.5 text-ink-600 dark:text-ink-300" title={origin.title}>
        <History className="size-3.5 shrink-0" aria-hidden="true" />
        <span>
          Mark moved from <time dateTime={origin.resultCreatedAt}>{formatResultDate(origin.resultCreatedAt)}</time>
          <span className="sr-only">, {origin.title}</span>
        </span>
      </span>
    </span>
  );
}

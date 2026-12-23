import { CircleAlert } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * Why a domain has no grade, in the words and the look of the run page: its
 * coverage notice and the "Not audited" rows of its domain table.
 */
export function NotAuditedNotice({ reason, className }: { reason: string; className?: string }) {
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-[10px] border border-amber-500/30 bg-amber-50 px-3 py-2.5 text-[13px] text-foreground dark:bg-amber-500/10",
        className
      )}
    >
      <CircleAlert
        aria-hidden="true"
        className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300"
      />
      <p className="min-w-0 break-words">
        <span className="font-medium text-amber-700 dark:text-amber-300">Not audited</span>
        {" · "}
        <span>{reason}</span>
      </p>
    </div>
  );
}

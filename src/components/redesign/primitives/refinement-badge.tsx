import { AlertTriangle, CircleAlert, type LucideIcon } from "lucide-react";

import type { AuditRefinementStatus } from "@/generated/prisma";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export interface RefinementBadgeProps {
  status: AuditRefinementStatus | null;
}

interface BadgeVariant {
  label: string;
  description: string;
  icon: LucideIcon;
  className: string;
  testId: string;
}

const LESS_PRECISE = "Score comparison may be less precise.";

// The text colours pair a dark shade for the light theme with the light shade
// for the dark theme: a 200 shade alone is unreadable on a light card.
const VARIANTS = {
  missing: {
    label: "Review unavailable",
    description: `Quality review status unavailable for this run. ${LESS_PRECISE}`,
    icon: CircleAlert,
    className: "border-slate-300/45 bg-slate-400/10 text-slate-700 dark:text-slate-200",
    testId: "refinement-badge-missing",
  },
  failed: {
    label: "Review failed",
    description: `Quality review failed for this run. ${LESS_PRECISE}`,
    icon: AlertTriangle,
    className: "border-slate-400/45 bg-slate-500/10 text-slate-700 dark:text-slate-200",
    testId: "refinement-badge-failed",
  },
  partial: {
    label: "Partial review",
    description: `Quality review was partial for this run. ${LESS_PRECISE}`,
    icon: CircleAlert,
    className: "border-amber-500/45 bg-amber-500/10 text-amber-800 dark:text-amber-200",
    testId: "refinement-badge-partial",
  },
} satisfies Record<string, BadgeVariant>;

export function RefinementBadge({ status }: RefinementBadgeProps) {
  if (status === "COMPLETED") return null;
  // PENDING/RUNNING runs are mid-refinement — they're not "partial review",
  // they're "not done yet". Render nothing rather than label them as failed.
  if (status === "PENDING" || status === "RUNNING") return null;

  const variant: BadgeVariant =
    status == null ? VARIANTS.missing : status === "FAILED" ? VARIANTS.failed : VARIANTS.partial;
  const Icon = variant.icon;

  // The visible label stays the name; the explanation follows it as text a
  // screen reader reads, and as the `title` a mouse user sees on hover.
  return (
    <Badge
      variant="outline"
      className={cn("px-1.5 py-0 text-[10px]", variant.className)}
      title={variant.description}
      data-testid={variant.testId}
    >
      <Icon className="h-3 w-3" />
      {variant.label}
      <span className="sr-only">. {variant.description}</span>
    </Badge>
  );
}

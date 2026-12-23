import Link from "next/link";
import { useId } from "react";

import { Badge } from "@/components/ui/badge";

export interface HiddenCounterProps {
  count: number;
  level: "run" | "domain";
  variant?: "in-app" | "external";
}

const TOOLTIP_COPY =
  "Findings with weak or contradicted evidence were filtered to ensure report quality.";

export function HiddenCounter({
  count,
  level,
  variant = "in-app",
}: HiddenCounterProps) {
  const explanationId = useId();
  if (count === 0) return null;

  const label = `${count} ${count === 1 ? "finding" : "findings"} hidden by quality review`;
  const badge = (
    <Badge
      variant="outline"
      className="border-amber-500/35 bg-amber-500/[0.08] font-mono text-[11px] text-amber-700 dark:text-amber-200"
      title={TOOLTIP_COPY}
      data-testid={`hidden-counter-${level}`}
    >
      {label}
    </Badge>
  );
  // The `title` shows only on hover over a span that takes no focus. A screen
  // reader reads this text after the badge, and "Learn more" carries it as its
  // description.
  const explanation = (
    <span id={explanationId} className="sr-only">
      {TOOLTIP_COPY}
    </span>
  );

  if (variant === "external") {
    return (
      <div className="mt-3 inline-flex items-center gap-2 text-xs text-muted-foreground">
        {badge}
        {explanation}
        <a
          href="/help/quality-review"
          aria-describedby={explanationId}
          target="_blank"
          rel="noopener"
          className="font-mono text-[11px] text-amber-700 underline dark:text-amber-300 decoration-amber-500/40 underline-offset-4"
        >
          Learn more
        </a>
      </div>
    );
  }

  return (
    <div className="mt-3 inline-flex items-center gap-2 text-xs text-muted-foreground">
      {badge}
      {explanation}
      <Link
        href="/help/quality-review"
        aria-describedby={explanationId}
        className="font-mono text-[11px] text-amber-700 underline dark:text-amber-300 decoration-amber-500/40 underline-offset-4"
      >
        Learn more
      </Link>
    </div>
  );
}

import Link from "next/link";
import { CircleAlert } from "lucide-react";

import type { AuditDomain } from "@/generated/prisma";
import { coverageMessage, type RunCoverage } from "@/lib/audit/coverage-message";
import { DOMAIN_META } from "@/lib/domain-labels";
import { cn } from "@/lib/utils";

export interface CoverageNoticeProps {
  coverage: RunCoverage | null | undefined;
  /** Adds one link per domain that was not audited. */
  hrefFor?: (domain: AuditDomain) => string;
  className?: string;
}

/**
 * Stands where the grade of a complete run stands: a partial run has no overall
 * grade, so the user reads how much was audited and which domains are left.
 * The text wraps, because a cut list of domains hides the ones to re-audit.
 */
export function CoverageNotice({
  coverage,
  hrefFor,
  className,
}: CoverageNoticeProps): React.ReactElement | null {
  const message = coverage ? coverageMessage(coverage) : null;
  if (!coverage || message === null) return null;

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
      <div className="min-w-0 space-y-1.5">
        <p className="break-words">{message}</p>
        {hrefFor && coverage.notEvaluated.length > 0 && (
          <ul aria-label="Domains that were not audited" className="flex flex-wrap gap-x-4 gap-y-1.5">
            {coverage.notEvaluated.map(({ domain }) => (
              <li key={domain}>
                <Link
                  href={hrefFor(domain)}
                  className="font-medium underline underline-offset-2 hover:no-underline"
                >
                  {DOMAIN_META[domain]?.label ?? domain}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

"use client";

import type { ComponentProps } from "react";
import Link from "next/link";
import { GitCompare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DisabledReason } from "@/components/redesign/primitives/disabled-reason";
import { compareUnavailableReason } from "@/lib/redesign/compare-availability";
import { cn } from "@/lib/utils";

type ButtonProps = ComponentProps<typeof Button>;

/**
 * "Compare audits" opens the domain comparison whenever a domain link is
 * supplied. Otherwise, it opens the project compare picker once there are two
 * completed audits and explains why it is disabled before then.
 */
export function CompareAuditsButton({
  projectSlug,
  completedRunCount,
  domainCompareHref,
  variant,
  size,
  className,
}: {
  projectSlug: string;
  completedRunCount: number;
  domainCompareHref?: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  className?: string;
}) {
  const reason = domainCompareHref === undefined ? compareUnavailableReason(completedRunCount) : null;
  const label = (
    <>
      <GitCompare />
      Compare audits
    </>
  );

  if (!reason) {
    return (
      <Button variant={variant} size={size} className={className} asChild>
        <Link href={domainCompareHref ?? `/projects/${projectSlug}/compare`}>{label}</Link>
      </Button>
    );
  }

  return (
    <DisabledReason reason={reason}>
      <Button
        type="button"
        variant={variant}
        size={size}
        aria-disabled="true"
        className={cn(className, "cursor-not-allowed opacity-50")}
      >
        {label}
      </Button>
    </DisabledReason>
  );
}

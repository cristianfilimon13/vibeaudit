"use client";

import { AlertTriangle, Play, X } from "lucide-react";

import { Button } from "@/components/ui/button";

export interface ReauditFailedBannerProps {
  domainLabel: string;
  error: string;
  /** Epoch ms of the re-audit's start, or null when the marker has none. */
  startedAt: number | null;
  /** Epoch ms the result on screen was saved, or null when unknown. */
  resultSavedAt: number | null;
  onRetry: () => void;
  onDismiss: () => void;
  retryDisabled?: boolean;
}

const TIME_FORMAT = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const DAY_FORMAT = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

function startedLabel(startedAt: number | null): string {
  if (startedAt === null) return "";
  const date = new Date(startedAt);
  return ` you started at ${TIME_FORMAT.format(date)} on ${DAY_FORMAT.format(date)}`;
}

/**
 * Where the findings on screen come from. A re-audit can fail before it saves
 * its result (the earlier result stays) or after (refinement or scoring
 * failed). A result saved after the re-audit started is that re-audit's.
 */
function sourceLabel(startedAt: number | null, resultSavedAt: number | null): string {
  if (startedAt === null || resultSavedAt === null) {
    return "The findings below are the last saved result of this domain.";
  }
  if (resultSavedAt >= startedAt) {
    return "The re-audit saved the findings below before it failed. The steps after that may not have run.";
  }
  return "The findings below come from the earlier audit of this domain.";
}

/**
 * A single-domain re-audit failed, but the domain still has a result. The page
 * keeps that result on screen, and this banner explains the surprise: the
 * re-audit did not finish, why, and where the findings below come from. It
 * stays until the user dismisses it or re-audits.
 */
export function ReauditFailedBanner({
  domainLabel,
  error,
  startedAt,
  resultSavedAt,
  onRetry,
  onDismiss,
  retryDisabled = false,
}: ReauditFailedBannerProps) {
  return (
    <section
      role="alert"
      className="flex flex-col gap-3 rounded-[16px] border border-destructive/30 bg-destructive/10 p-4 sm:flex-row sm:items-start sm:justify-between"
    >
      <div className="flex min-w-0 gap-3">
        <AlertTriangle
          className="mt-0.5 h-4 w-4 shrink-0 text-red-700 dark:text-red-300"
          aria-hidden
        />
        <div className="min-w-0 space-y-1 text-sm">
          <p className="font-medium text-red-700 dark:text-red-300">Re-audit failed</p>
          <p className="text-foreground">
            The re-audit of {domainLabel}
            {startedLabel(startedAt)} did not finish.
          </p>
          <p className="whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
            {error}
          </p>
          <p className="text-muted-foreground">{sourceLabel(startedAt, resultSavedAt)}</p>
        </div>
      </div>
      <div className="flex shrink-0 gap-2">
        <Button size="sm" onClick={onRetry} disabled={retryDisabled}>
          <Play className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          Re-audit
        </Button>
        <Button size="sm" variant="outline" onClick={onDismiss}>
          <X className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          Dismiss
        </Button>
      </div>
    </section>
  );
}

"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { Check, Loader2, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  RunConfirmDialog,
  hasDollarEstimate,
  isRunEstimate,
  type RunEstimate,
} from "@/components/audit/run-confirm-dialog";
import {
  type ActiveAuditStatus,
  statusLabel,
} from "@/lib/audit/run-statuses";
import { formatCost, formatTokenEstimate } from "@/lib/usage/format";
import { useProjectRoute } from "@/components/routing/project-route-provider";

export type RunButtonActiveStatus = ActiveAuditStatus;
export type RunButtonEstimateEngine =
  | "claude_sdk"
  | "claude_api"
  | "claude_cli"
  | "codex_cli"
  | "openrouter";

interface ActiveRun {
  id: string;
  status: RunButtonActiveStatus;
}

interface RunButtonProps {
  projectId: string;
  activeRun: ActiveRun | null;
  justCompleted: { runId: string } | null;
  optimistic: boolean;
  onRun: (options?: { confirmed?: boolean }) => void;
  useByok?: boolean;
  effectiveCapUsd?: number | null;
  estimateEngine?: RunButtonEstimateEngine;
  estimateModel?: string | null;
  comparative?: boolean;
  // The branch of the next run when it is not the main branch: the estimate takes
  // its comparative baseline from that branch.
  branch?: string | null;
}

export function RunButton({
  projectId,
  activeRun,
  justCompleted,
  optimistic,
  onRun,
  useByok = false,
  effectiveCapUsd = null,
  estimateEngine,
  estimateModel = null,
  comparative = false,
  branch = null,
}: RunButtonProps) {
  const { projectSlug, resolveRunSlug } = useProjectRoute();
  const [estimate, setEstimate] = useState<RunEstimate | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const estimateId = useId();
  const linkRef = useRef<HTMLAnchorElement>(null);
  const startedHereRef = useRef(false);
  const hasActiveRun = activeRun !== null;

  // The button that started the run gives way to the link of that run. Its
  // focus moves with it, unless the user is already somewhere else.
  useEffect(() => {
    if (!hasActiveRun || !startedHereRef.current) return;
    startedHereRef.current = false;
    if (document.activeElement === document.body) linkRef.current?.focus();
  }, [hasActiveRun]);

  useEffect(() => {
    if (activeRun || justCompleted || optimistic) return;
    let mounted = true;
    const searchParams = new URLSearchParams();
    if (estimateEngine) searchParams.set("engine", estimateEngine);
    if (estimateEngine === "openrouter" && estimateModel) {
      searchParams.set("model", estimateModel);
    }
    if (comparative) searchParams.set("comparative", "true");
    if (branch) searchParams.set("branch", branch);
    const query = searchParams.toString();

    fetch(`/api/projects/${projectId}/runs/estimate${query ? `?${query}` : ""}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (!mounted) return;
        setEstimate(isRunEstimate(data) ? data : null);
      })
      .catch(() => {
        if (mounted) setEstimate(null);
      });

    return () => {
      mounted = false;
    };
  }, [
    activeRun,
    branch,
    comparative,
    estimateEngine,
    estimateModel,
    justCompleted,
    optimistic,
    projectId,
  ]);

  if (activeRun) {
    const label = statusLabel(activeRun.status);
    const activeRunSlug = resolveRunSlug(activeRun.id);
    const href = activeRunSlug
      ? `/projects/${projectSlug}/runs/${activeRunSlug}`
      : `/projects/${projectSlug}`;
    return (
      <Button asChild variant="default" data-state="running">
        <Link ref={linkRef} href={href} aria-label={`${label} Open the audit`}>
          <span className="pointer-events-none inline-flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            {label}
          </span>
        </Link>
      </Button>
    );
  }

  if (justCompleted && !optimistic) {
    const justCompletedSlug = resolveRunSlug(justCompleted.runId);
    const href = justCompletedSlug
      ? `/projects/${projectSlug}/runs/${justCompletedSlug}`
      : `/projects/${projectSlug}`;
    return (
      <Button asChild variant="success" data-state="completed">
        <Link href={href} aria-label="Audit complete">
          <Check className="mr-2 h-4 w-4" />
          Audit complete ✓
        </Link>
      </Button>
    );
  }

  const passiveEstimate = optimistic ? null : getPassiveEstimateLabel(estimate);
  const start = (options?: { confirmed?: boolean }) => {
    startedHereRef.current = true;
    onRun(options);
  };
  const handleClick = () => {
    if (optimistic) return;
    if (estimate?.isFirstRun) {
      setDialogOpen(true);
      return;
    }
    start();
  };

  // The estimate sits next to the button, not in its label: the button keeps
  // one width while the estimate loads or changes with the engine.
  // While the run starts this stays the same mounted button: a swap, or
  // `disabled`, would drop the keyboard focus it has.
  return (
    <>
      <span className="inline-flex items-center gap-3">
        {passiveEstimate && (
          <span
            id={estimateId}
            data-testid="run-estimate"
            className="whitespace-nowrap font-mono text-xs text-muted-foreground"
          >
            {passiveEstimate}
          </span>
        )}
        <Button
          onClick={handleClick}
          data-state={optimistic ? "optimistic" : "idle"}
          aria-disabled={optimistic ? "true" : undefined}
          aria-describedby={passiveEstimate ? estimateId : undefined}
          className="aria-disabled:cursor-wait aria-disabled:opacity-50"
        >
          {optimistic ? (
            <span className="pointer-events-none inline-flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              Audit running…
            </span>
          ) : (
            <>
              <Play className="mr-2 h-4 w-4" />
              Run audit
            </>
          )}
        </Button>
      </span>
      <RunConfirmDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        estimate={estimate}
        onConfirm={() => {
          setDialogOpen(false);
          start({ confirmed: true });
        }}
        useByok={useByok}
        effectiveCapUsd={effectiveCapUsd}
      />
    </>
  );
}

function getPassiveEstimateLabel(estimate: RunEstimate | null): string | null {
  if (!estimate || estimate.isFirstRun) return null;
  if (!hasDollarEstimate(estimate)) {
    return `~${formatTokenEstimate(estimate.estimatedTokens)} tokens`;
  }
  return `~${formatCost(estimate.usdLow)}-${formatCost(estimate.usdHigh)}`;
}

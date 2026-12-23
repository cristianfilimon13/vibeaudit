"use client";

import { Play } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatCost, formatTokens } from "@/lib/usage/format";

export interface RunEstimate {
  usdLow: number | null;
  usdHigh: number | null;
  usdEstimate: number | null;
  estimatedTokens: number;
  basis: "model" | "history";
  isFirstRun: boolean;
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

export function isRunEstimate(value: unknown): value is RunEstimate {
  if (!value || typeof value !== "object") return false;
  const estimate = value as Record<string, unknown>;
  return (
    isNullableNumber(estimate.usdLow) &&
    isNullableNumber(estimate.usdHigh) &&
    isNullableNumber(estimate.usdEstimate) &&
    typeof estimate.estimatedTokens === "number" &&
    (estimate.basis === "model" || estimate.basis === "history") &&
    typeof estimate.isFirstRun === "boolean"
  );
}

interface RunConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  estimate: RunEstimate | null;
  onConfirm: () => void;
  confirming?: boolean;
  useByok?: boolean;
  effectiveCapUsd?: number | null;
}

export function hasDollarEstimate(
  estimate: RunEstimate | null
): estimate is RunEstimate & {
  usdLow: number;
  usdHigh: number;
  usdEstimate: number;
} {
  return (
    estimate !== null &&
    typeof estimate.usdLow === "number" &&
    typeof estimate.usdHigh === "number" &&
    typeof estimate.usdEstimate === "number"
  );
}

function estimateLabel(estimate: RunEstimate | null): string {
  if (!estimate) return "Estimate unavailable";
  if (!hasDollarEstimate(estimate)) {
    return `~${formatTokens(estimate.estimatedTokens)} tokens`;
  }
  return `~${formatTokens(estimate.estimatedTokens)} tokens · ~${formatCost(
    estimate.usdLow
  )}-${formatCost(estimate.usdHigh)}`;
}

export function RunConfirmDialog({
  open,
  onOpenChange,
  estimate,
  onConfirm,
  confirming = false,
  useByok = false,
  effectiveCapUsd = null,
}: RunConfirmDialogProps) {
  const noDollarEstimate = estimate !== null && !hasDollarEstimate(estimate);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Run baseline audit?</DialogTitle>
          <DialogDescription>
            {estimateLabel(estimate)}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2 rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">
          {useByok && !noDollarEstimate && (
            <p>
              This run is billed to your Anthropic key.
            </p>
          )}
          <p>
            {noDollarEstimate
              ? "No dollar cost for this engine."
              : effectiveCapUsd !== null
              ? `30-day cap: ${formatCost(effectiveCapUsd)}.`
              : "The 30-day cap applies before the run starts."}
          </p>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={confirming}
          >
            Cancel
          </Button>
          <Button type="button" onClick={onConfirm} disabled={confirming}>
            <Play className="mr-2 h-4 w-4" />
            Run audit
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

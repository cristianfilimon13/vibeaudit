"use client";

import type { ReactNode } from "react";
import { Toggle } from "@/components/redesign/primitives/toggle";
import { cn } from "@/lib/utils";

interface NextRunStripProps {
  // A run is active or starting: the options do not apply until it ends.
  busy: boolean;
  // The engine picker, only when the session may choose the engine.
  engineSelector?: ReactNode;
  // The branch picker. Absent for a plain folder, which has no branches.
  branchPicker?: ReactNode;
  trackChanges: boolean;
  onTrackChangesChange: (checked: boolean) => void;
  // The run a comparative run compares against: the latest completed one on the
  // branch of the next run. null: no such run yet.
  baselineRunNumber: number | null;
  // The branch to name when there is no baseline. null: the project has no
  // completed run on any branch.
  branchWithoutBaseline?: string | null;
  // The Run audit button (RunButton), with its estimate.
  children: ReactNode;
}

// Everything that configures the next run, in the order you decide it:
// engine, branch, mode, cost, Run audit. Project navigation stays out of this strip.
export function NextRunStrip({
  busy,
  engineSelector,
  branchPicker,
  trackChanges,
  onTrackChangesChange,
  baselineRunNumber,
  branchWithoutBaseline = null,
  children,
}: NextRunStripProps) {
  return (
    <div
      role="group"
      aria-label="Next run"
      className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-[12px] border bg-background/60 py-2.5 pl-3.5 pr-2.5"
    >
      <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
        Next run
      </span>
      {busy ? (
        <span className="text-sm text-muted-foreground">
          Options come back when the current audit ends.
        </span>
      ) : (
        <>
          {engineSelector}
          {engineSelector && <StripDivider />}
          {branchPicker}
          {branchPicker && <StripDivider />}
          <TrackChangesOption
            checked={trackChanges}
            onChange={onTrackChangesChange}
            baselineRunNumber={baselineRunNumber}
            branchWithoutBaseline={branchWithoutBaseline}
          />
        </>
      )}
      <div className="ml-auto">{children}</div>
    </div>
  );
}

function StripDivider() {
  return <span aria-hidden="true" className="hidden h-5 w-px bg-border sm:block" />;
}

function TrackChangesOption({
  checked,
  onChange,
  baselineRunNumber,
  branchWithoutBaseline,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  baselineRunNumber: number | null;
  branchWithoutBaseline: string | null;
}) {
  const available = baselineRunNumber !== null;
  const label = available ? `Track changes since run #${baselineRunNumber}` : "Track changes";

  return (
    <label
      className={cn(
        "flex items-center gap-2 text-sm",
        available ? "cursor-pointer text-foreground" : "text-muted-foreground"
      )}
    >
      <Toggle
        checked={available && checked}
        onChange={onChange}
        disabled={!available}
        aria-label={label}
      />
      <span>{label}</span>
      {available ? (
        <span className="text-muted-foreground">
          · Carries the open findings of run #{baselineRunNumber} forward and marks what got fixed.
        </span>
      ) : (
        <span className="text-muted-foreground/80">
          {branchWithoutBaseline
            ? `· needs a completed run on ${branchWithoutBaseline} first`
            : "· needs a completed run first"}
        </span>
      )}
    </label>
  );
}

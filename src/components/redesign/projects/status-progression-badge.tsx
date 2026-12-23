"use client";

import { Badge } from "@/components/ui/badge";

export function deriveProjectStage(input: {
  repoStatus?: string | null;
  promptGenerationStatus?: string | null;
  latestRunStatus?: string | null;
}) {
  // An active AuditRun is the source of truth — its status overrides the project's
  // own pipeline state (a PREPARING_INDEX run already says "Preparing", regardless
  // of whether repoStatus is still CLONING or INDEXING).
  const runStatus = input.latestRunStatus;
  if (
    runStatus === "PREPARING_CLONE" ||
    runStatus === "PREPARING_INDEX" ||
    runStatus === "PREPARING_PROMPTS"
  ) {
    return "Preparing...";
  }
  if (
    runStatus === "PENDING" ||
    runStatus === "RUNNING" ||
    runStatus === "PARSING"
  ) {
    return "Running...";
  }
  if (runStatus === "REFINING") return "Refining...";

  if (input.repoStatus === "PENDING") return "Queued";
  if (input.repoStatus === "CLONING") return "Cloning repo...";
  if (input.repoStatus === "INDEXING") return "Indexing code graph...";
  if (input.repoStatus === "FAILED") return "Failed";
  if (input.promptGenerationStatus === "FAILED") return "Failed";
  // Only GENERATING means a generation runs now. PENDING is written only by the
  // cancel of a generation, so it means "stopped", not "queued".
  if (input.repoStatus === "READY" && input.promptGenerationStatus === "GENERATING") {
    return "Generating prompts...";
  }
  return "Ready";
}

export function StatusProgressionBadge(props: {
  repoStatus?: string | null;
  promptGenerationStatus?: string | null;
  latestRunStatus?: string | null;
}) {
  const label = deriveProjectStage(props);
  if (label === "Ready") return null;
  return <Badge variant={label === "Failed" ? "destructive" : "outline"}>{label}</Badge>;
}

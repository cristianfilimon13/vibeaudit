"use client";

import { Badge } from "@/components/ui/badge";

type FindingSource = "LLM" | "STATIC_ANALYZER" | "CHECKLIST";

const SOURCES: Record<FindingSource, { label: string; explanation: string }> = {
  CHECKLIST: {
    label: "Check",
    explanation: "Deterministic check from the project checklist",
  },
  STATIC_ANALYZER: {
    label: "Static",
    explanation: "Static analyzer evidence from repo files or existing artifacts",
  },
  LLM: {
    label: "LLM",
    explanation: "Finding reported by the language model audit",
  },
};

export function FindingSourceBadge({ source }: { source: FindingSource }) {
  const { label, explanation } = SOURCES[source] ?? SOURCES.LLM;

  // The visible label stays the name; the explanation follows it as text a
  // screen reader reads, and as the `title` a mouse user sees on hover.
  return (
    <Badge variant="outline" className="font-mono text-xs" title={explanation}>
      {label}
      <span className="sr-only">. {explanation}</span>
    </Badge>
  );
}

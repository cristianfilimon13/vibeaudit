"use client";

import { memo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, ShieldCheck, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { SEVERITY_STYLES } from "@/lib/severity-styles";
import { DOMAIN_META } from "@/lib/domain-labels";
import { useFocusAfterStatusChange } from "@/hooks/use-focus-after-status-change";
import { tierOf } from "@/lib/findings/tiers";
import { MarkAsAcceptedRiskModal } from "@/components/accepted-risks/mark-as-accepted-risk-modal";
import { FindingSourceBadge } from "./finding-source-badge";
import { FindingAgeBadge } from "./finding-age-badge";
import { FindingTierBadge } from "./finding-tier-badge";

const STATUS_LABELS: Record<string, string> = {
  FIXED: "Fixed",
  ACCEPTED_RISK: "Accepted",
  FALSE_POSITIVE: "False Positive",
  RESOLVED: "Resolved · ready to re-check",
};

type FindingSource = "LLM" | "STATIC_ANALYZER";

interface StaticSourceMetadata {
  analyzerId?: string;
  analyzerVersion?: string;
  ruleId?: string;
  confidence?: string;
  evidence?: string[];
}

interface FindingCardProps {
  projectId?: string;
  finding: {
    id: string;
    severity: string;
    status: string;
    title: string;
    description: string;
    filePath: string | null;
    lineNumber: number | null;
    codeSnippet: string | null;
    suggestion: string | null;
    category: string;
    findingRef?: string | null;
    source?: FindingSource;
    sourceMetadata?: StaticSourceMetadata | null;
    analyzerRun?: {
      analyzerId: string;
      analyzerVersion: string;
      status: string;
      durationMs: number | null;
    } | null;
    acceptedRisk?: { arId: string; title: string } | null;
    firstSeenAt?: string | null;
    occurrenceCount?: number | null;
    lineageStatus?: string | null;
    auditResult?: {
      auditPrompt: { domain: string; name: string };
    };
  };
  onStatusChange?: (id: string, status: string) => void;
  onVerifyFix?: (id: string) => Promise<void>;
  onRefresh?: () => void;
  showDomain?: boolean;
}

function FindingCardImpl({
  projectId,
  finding,
  onStatusChange,
  onVerifyFix,
  onRefresh,
  showDomain,
}: FindingCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [arModalOpen, setArModalOpen] = useState(false);
  const [verifying, setVerifying] = useState(false);
  // A status change removes the button the user pressed, and it can move the
  // card to another tier section. Focus follows the card's own toggle.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const expectStatusChange = useFocusAfterStatusChange(
    finding.id,
    finding.status,
    toggleRef
  );

  const tier = tierOf(finding);
  const dimmed = tier === "accepted" || tier === "falsePositive" || tier === "resolved";
  const showStatusBadge = finding.status !== "OPEN" && tier !== "resolved";
  const statusLabel = STATUS_LABELS[finding.status] ?? finding.status;
  // Legacy sub-tag (Finding.category). Hidden for "General" and for any
  // value DOMAIN_META doesn't recognize (free-text static-analyzer categories, stale
  // legacy data) — DOMAIN_META only has keys for the 23 real enum domains.
  const subtagLabel = DOMAIN_META[finding.category]?.label;
  const statusBadgeClassName =
    finding.status === "FIXED"
      ? "border-grade-a/20 bg-grade-a/10 text-grade-a"
      : finding.status === "RESOLVED"
        ? "border-amber-500/20 bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300"
        : "";
  const analyzerLabel =
    finding.analyzerRun
      ? `${finding.analyzerRun.analyzerId}@${finding.analyzerRun.analyzerVersion}`
      : finding.sourceMetadata?.analyzerId;
  const ruleId = finding.sourceMetadata?.ruleId;
  const evidence = finding.sourceMetadata?.evidence ?? [];

  return (
    // A dimmed card (accepted risk, false positive, fixed) mutes its title
    // colour. Element opacity would drop every text in it, the details
    // included, below 4.5:1.
    <div className="overflow-hidden rounded-xl border bg-card">
      <div className="grid md:grid-cols-[minmax(0,1fr)_auto]">
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={expanded}
          className="grid cursor-pointer gap-3 px-4 py-3 text-left transition hover:bg-muted/40 md:grid-cols-[auto_1fr_auto] md:items-center"
          onClick={() => setExpanded(!expanded)}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <Badge
              variant="secondary"
              className={cn("font-mono text-[10px]", SEVERITY_STYLES[finding.severity] || "")}
            >
              {finding.severity}
            </Badge>
            {subtagLabel && (
              <Badge variant="outline" className="text-xs">
                {subtagLabel}
              </Badge>
            )}
            {showDomain && finding.auditResult?.auditPrompt?.domain && (
              <Badge variant="outline" className="text-xs">
                {DOMAIN_META[finding.auditResult.auditPrompt.domain]?.label ??
                  finding.auditResult.auditPrompt.domain}
              </Badge>
            )}
            {finding.source && <FindingSourceBadge source={finding.source} />}
            {finding.findingRef && (
              <Badge variant="outline" className="font-mono text-xs">
                {finding.findingRef}
              </Badge>
            )}
          </div>
          <div className="min-w-0">
            <p
              className={cn(
                "truncate text-sm font-medium",
                // ink-600, not the muted foreground: it passes 4.5:1 on the
                // card in light mode, like the dimmed row title.
                dimmed && "text-ink-600 dark:text-muted-foreground"
              )}
            >
              {finding.title}
            </p>
            {finding.filePath && (
              <p className="truncate font-mono text-[11px] text-muted-foreground">
                {finding.filePath}
                {finding.lineNumber ? `:${finding.lineNumber}` : ""}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <FindingAgeBadge
              firstSeenAt={finding.firstSeenAt}
              occurrenceCount={finding.occurrenceCount}
            />
            <FindingTierBadge
              status={finding.status}
              lineageStatus={finding.lineageStatus}
            />
            {finding.acceptedRisk && (
              <Badge
                variant="secondary"
                className="text-xs bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
              >
                {finding.acceptedRisk.arId}
              </Badge>
            )}
            {showStatusBadge && (
              <Badge
                variant="outline"
                className={cn("inline-flex items-center gap-1 text-xs", statusBadgeClassName)}
              >
                {finding.status === "FIXED" && <ShieldCheck className="h-3 w-3" />}
                {statusLabel}
              </Badge>
            )}
            {expanded ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </div>
        </button>
        {onVerifyFix && finding.status === "RESOLVED" && (
          <div className="flex items-center px-4 pb-3 md:py-3 md:pl-0">
            <button
              className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-xs text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/30 disabled:pointer-events-none disabled:opacity-50"
              disabled={verifying}
              onClick={async () => {
                expectStatusChange();
                setVerifying(true);
                try {
                  await onVerifyFix(finding.id);
                } finally {
                  setVerifying(false);
                }
              }}
            >
              {verifying ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              {verifying ? "Verifying..." : "Verify"}
            </button>
          </div>
        )}
      </div>

      {expanded && (
        <div className="grid gap-4 border-t bg-muted/20 p-4 text-sm lg:grid-cols-[1fr_1fr]">
          <div className="space-y-3">
            {finding.source === "STATIC_ANALYZER" && (
              <div className="rounded-lg border bg-card p-4">
                <p className="mb-2 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                  Static analyzer
                </p>
                <div className="space-y-1 font-mono text-xs text-muted-foreground">
                  {analyzerLabel && <p>{analyzerLabel}</p>}
                  {ruleId && <p>Rule: {ruleId}</p>}
                  {finding.sourceMetadata?.confidence && (
                    <p>Confidence: {finding.sourceMetadata.confidence}</p>
                  )}
                </div>
                {evidence.length > 0 && (
                  <ul className="mt-3 list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                    {evidence.slice(0, 4).map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {finding.description && (
              <div className="rounded-lg border bg-card p-4">
                <p className="mb-2 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                  What&apos;s wrong
                </p>
                <p className="leading-6">{finding.description}</p>
              </div>
            )}

            {finding.suggestion && (
              <div className="rounded-lg border bg-card p-4">
                <p className="mb-2 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                  Suggested fix
                </p>
                <p className="leading-6">{finding.suggestion}</p>
              </div>
            )}

            {finding.acceptedRisk && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/20 dark:text-amber-300">
                Linked to <span className="font-medium">{finding.acceptedRisk.arId}</span>:{" "}
                {finding.acceptedRisk.title}
              </div>
            )}
          </div>

          {finding.codeSnippet && (
            <pre className="overflow-x-auto rounded-lg border bg-background p-4 font-mono text-xs leading-6">
              <code>{finding.codeSnippet}</code>
            </pre>
          )}

          {onStatusChange && finding.status === "OPEN" && (
            <div className="flex flex-wrap gap-2 lg:col-span-2">
              <button
                className="cursor-pointer text-xs text-green-700 underline hover:text-green-900 dark:text-green-400 dark:hover:text-green-300"
                onClick={(e) => {
                  e.stopPropagation();
                  expectStatusChange();
                  onStatusChange(finding.id, "RESOLVED");
                }}
              >
                Mark as Resolved
              </button>
              <button
                className="cursor-pointer text-xs text-muted-foreground underline hover:text-foreground"
                onClick={(e) => {
                  e.stopPropagation();
                  expectStatusChange();
                  onStatusChange(finding.id, "FALSE_POSITIVE");
                }}
              >
                False Positive
              </button>
              {projectId && (
                <button
                  className="cursor-pointer text-xs text-amber-700 underline hover:text-amber-900 dark:text-amber-400 dark:hover:text-amber-300"
                  onClick={(e) => {
                    e.stopPropagation();
                    setArModalOpen(true);
                  }}
                >
                  Mark as Accepted Risk
                </button>
              )}
            </div>
          )}

        </div>
      )}

      {projectId && (
        <MarkAsAcceptedRiskModal
          projectId={projectId}
          findingId={finding.id}
          open={arModalOpen}
          onOpenChange={setArModalOpen}
          onSuccess={() => {
            expectStatusChange();
            onRefresh?.();
          }}
        />
      )}
    </div>
  );
}

// Memoize so a finding card only re-renders when its own props
// change (reference-equal callbacks from the list parent are suppressed), keeping
// large finding lists from re-rendering every card on each parent update.
export const FindingCard = memo(FindingCardImpl);

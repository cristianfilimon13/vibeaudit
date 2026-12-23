"use client";

import { useCallback } from "react";
import { toast } from "sonner";
import { EmptyActiveNotice } from "@/components/findings/empty-active-notice";
import { toastGithubAccessRefusal } from "@/components/redesign/projects/disconnected-banner";
import { groupIntoTiers } from "@/lib/findings/tiers";
import { FindingCard } from "./finding-card";

interface Finding {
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
  source?: "LLM" | "STATIC_ANALYZER";
  sourceMetadata?: {
    analyzerId?: string;
    analyzerVersion?: string;
    ruleId?: string;
    confidence?: string;
    evidence?: string[];
  } | null;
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
}

interface FindingListProps {
  projectId?: string;
  runId?: string;
  findings: Finding[];
  onUpdate?: () => void;
  showDomain?: boolean;
  /** False when the instance has no GitHub App: a refused re-check then offers no GitHub sign-in. */
  githubAppEnabled: boolean;
}

export function FindingList({
  projectId,
  runId,
  findings,
  onUpdate,
  showDomain,
  githubAppEnabled,
}: FindingListProps) {
  const tiers = groupIntoTiers(findings);
  const tierSections = [
    { key: "active", label: "Active", findings: tiers.active },
    { key: "accepted", label: "Accepted risk", findings: tiers.accepted },
    { key: "falsePositive", label: "False positive", findings: tiers.falsePositive },
    { key: "resolved", label: "Resolved / Fixed", findings: tiers.resolved },
  ] as const;

  // Memoize the callbacks so the React.memo on FindingCard actually
  // suppresses re-renders — recreating these every render would defeat it.
  const handleStatusChange = useCallback(
    async (id: string, status: string) => {
      try {
        const res = await fetch(`/api/findings/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status }),
        });
        if (!res.ok) {
          toast.error("Failed to update finding");
          return;
        }
        toast.success(
          `Finding marked as ${status.toLowerCase().replace(/_/g, " ")}`,
        );
        onUpdate?.();
      } catch {
        toast.error("Something went wrong");
      }
    },
    [onUpdate],
  );

  const handleVerifyFix = useCallback(
    async (id: string) => {
      if (!runId) return;
      try {
        const res = await fetch(`/api/runs/${runId}/rescan`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ findingIds: [id] }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => null);
          toastGithubAccessRefusal(data, "Failed to verify finding", { githubAppEnabled });
          return;
        }
        const data = await res.json();
        const result = data.results?.[0];
        // The finding changed while the check ran (the user marked it, for
        // one): the server kept that change, so the verdict did not land. A
        // failed check had no verdict: its failure shows below.
        if (data.skipped > 0 && !result?.failed) {
          toast.info("This finding changed during the re-check, so the verdict was not applied.");
          onUpdate?.();
          return;
        }
        if (result?.failed) {
          toast.error("Re-check failed. The finding keeps its status.", {
            description: result.reasoning,
            duration: 12_000,
          });
        } else if (result?.verdict === "FIXED") {
          toast.success("Finding verified as fixed");
        } else if (result?.verdict === "PARTIALLY_FIXED") {
          toast.warning("Finding partially fixed — reverted to open");
        } else {
          toast.warning("Finding still present — reverted to open");
        }
        // A git source is re-checked at its last commit. The server
        // says so; show it when the verdict says the fix is not there.
        if (data.notice && !result?.failed && result?.verdict !== "FIXED") toast.info(data.notice);
        onUpdate?.();
      } catch {
        toast.error("Something went wrong");
      }
    },
    [runId, onUpdate, githubAppEnabled],
  );

  if (findings.length === 0) {
    return (
      <div role="status" className="rounded-lg border border-dashed p-8 text-center">
        <p className="text-muted-foreground">No findings.</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {tiers.active.length === 0 && <EmptyActiveNotice />}
      {tierSections.map((section) =>
        section.findings.length > 0 ? (
          <section key={section.key} className="space-y-2">
            <div className="font-mono text-[10px] font-semibold uppercase text-muted-foreground">
              {section.label}
            </div>
            {section.findings.map((finding) => (
              <FindingCard
                key={finding.id}
                projectId={projectId}
                finding={finding}
                onStatusChange={handleStatusChange}
                onVerifyFix={runId ? handleVerifyFix : undefined}
                onRefresh={onUpdate}
                showDomain={showDomain}
              />
            ))}
          </section>
        ) : null,
      )}
    </div>
  );
}

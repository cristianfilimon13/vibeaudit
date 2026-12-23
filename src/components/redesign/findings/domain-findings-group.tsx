"use client";

import { NotAuditedNotice } from "@/components/audit/not-audited-notice";
import { EmptyActiveNotice } from "@/components/findings/empty-active-notice";
import { AuditorSummary } from "@/components/redesign/findings/auditor-summary";
import { FindingRow, type FindingRowData } from "@/components/redesign/primitives/finding-row";
import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { Section } from "@/components/redesign/primitives/section";
import { DOMAIN_META } from "@/lib/domain-labels";
import type { CleanupEffort } from "@/lib/findings/grade";
import { groupIntoTiers } from "@/lib/findings/tiers";
import {
  buildSourceLink,
  type SourceLinkProject,
} from "@/lib/redesign/source-link";

export interface DomainFindingData extends FindingRowData {
  status: string;
  rawFilePath: string | null;
  lineNumber: number | null;
  lineageStatus?: string | null;
  firstSeenAt?: string | null;
  occurrenceCount?: number | null;
  source?: "LLM" | "STATIC_ANALYZER";
  analyzerRun?: {
    analyzerId: string;
    analyzerVersion: string;
  } | null;
}

export interface DomainFindingsGroupProps {
  domain: string;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  summary?: string | null;
  /**
   * Why the domain has no grade, or null when its audit finished. An empty list
   * of a domain that was not audited is not a clean result.
   */
  notAudited?: string | null;
  findings: DomainFindingData[];
  project: SourceLinkProject;
  runBranch: string | null;
  openId: string | null;
  onToggle: (id: string) => void;
  onRecheck?: (id: string) => void;
  recheckingId?: string | null;
}

export function DomainFindingsGroup({
  domain,
  grade,
  cleanupEffort,
  summary,
  notAudited = null,
  findings,
  project,
  runBranch,
  openId,
  onToggle,
  onRecheck,
  recheckingId,
}: DomainFindingsGroupProps) {
  const label = DOMAIN_META[domain]?.label ?? domain;
  const count = findings.length;
  const resolvedCount = findings.filter((finding) => finding.status === "RESOLVED").length;
  const fixedCount = findings.filter((finding) => finding.status === "FIXED").length;
  const tiers = groupIntoTiers(findings);
  const tierSections = [
    { key: "active", label: "Active", findings: tiers.active },
    { key: "accepted", label: "Accepted risk", findings: tiers.accepted },
    { key: "falsePositive", label: "False positive", findings: tiers.falsePositive },
    { key: "resolved", label: "Resolved / Fixed", findings: tiers.resolved },
  ] as const;

  return (
    <Section
      title={label}
      action={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {resolvedCount > 0 && (
            <span className="rounded-[4px] border border-amber-500/20 bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">
              {resolvedCount} ready to re-check
            </span>
          )}
          {fixedCount > 0 && (
            <span className="rounded-[4px] border border-grade-a/20 bg-grade-a/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-grade-a">
              {fixedCount} fixed
            </span>
          )}
          {notAudited === null && (
            <>
              <GradePill grade={grade} size="md" />
              <EffortBadge effort={cleanupEffort ?? null} size="md" />
            </>
          )}
          {(notAudited === null || count > 0) && (
            <span className="font-mono text-[11px] text-muted-foreground">
              {count} {count === 1 ? "finding" : "findings"}
            </span>
          )}
        </div>
      }
    >
      {notAudited !== null && (
        <NotAuditedNotice reason={notAudited} className={count > 0 ? "mb-4" : undefined} />
      )}
      {count === 0 ? (
        notAudited === null && (
          <div role="status" className="py-6 text-center text-sm text-muted-foreground">
            No findings in this domain.
          </div>
        )
      ) : (
        <div className="space-y-4">
          <AuditorSummary summary={summary} />
          {notAudited === null && tiers.active.length === 0 && <EmptyActiveNotice />}
          {tierSections.map((section) =>
            section.findings.length > 0 ? (
              <section key={section.key} className="space-y-3">
                <div className="font-mono text-[10px] font-semibold uppercase text-muted-foreground">
                  {section.label}
                </div>
                {section.findings.map((finding) => (
                  <div key={finding.id} id={`finding-${finding.id}`}>
                    {finding.source === "STATIC_ANALYZER" && (
                      <div className="mb-2 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                        <span className="rounded-md border px-2 py-1">Static analyzer</span>
                        {finding.analyzerRun && (
                          <span>
                            {finding.analyzerRun.analyzerId}@{finding.analyzerRun.analyzerVersion}
                          </span>
                        )}
                      </div>
                    )}
                    <FindingRow
                      finding={finding}
                      expanded={openId === finding.id}
                      onToggle={() => onToggle(finding.id)}
                      onRecheck={onRecheck}
                      rechecking={recheckingId === finding.id}
                      sourceLink={buildSourceLink(project, runBranch, {
                        filePath: finding.rawFilePath,
                        lineNumber: finding.lineNumber,
                      })}
                    />
                  </div>
                ))}
              </section>
            ) : null
          )}
        </div>
      )}
    </Section>
  );
}

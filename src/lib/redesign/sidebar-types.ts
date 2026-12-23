import type { RunCoverage } from "@/lib/audit/coverage-message";
import type { CleanupEffort } from "@/lib/findings/grade";
import type { SeverityCounts } from "@/lib/redesign/severity";

export interface SidebarProject {
  id: string;
  name: string;
  href: string;
  /** Of the run the numbers come from. A partial run has no grade and no effort. */
  coverage: RunCoverage | null;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  findingCount: number;
  severityCounts?: SeverityCounts;
}

export interface SidebarDomainItem {
  id: string;
  label: string;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  score?: number | null;
  /** The run expected this domain and its audit did not finish. */
  notAudited?: boolean;
  count: number;
  href?: string;
}

export interface SidebarFindingItem {
  id: string;
  severity: string;
  title: string;
  href?: string;
}

export interface SidebarAuditItem {
  id: string;
  runNumber: number;
  /** Of this run. A partial run has no grade, effort or score. */
  coverage?: RunCoverage | null;
  grade: string | null;
  cleanupEffort?: CleanupEffort | null;
  score: number | null;
  date: string | Date;
  href?: string;
  current?: boolean;
}

export type SidebarContext =
  | { kind: null }
  | { kind: "domains"; items?: SidebarDomainItem[]; activeDomainId?: string }
  | {
      kind: "findings";
      items?: SidebarFindingItem[];
      activeFindingId?: string;
      /**
       * Called when the user picks a finding link. A hash-only Link navigates
       * with history.pushState, which fires no hashchange, so the page learns
       * about the pick here and opens, scrolls to and focuses the finding.
       */
      onSelectFinding?: (findingId: string) => void;
    }
  | { kind: "audits"; items?: SidebarAuditItem[]; currentRunId?: string };

export interface SidebarContextValue {
  open: boolean;
  toggle: () => void;
  setOpen: (open: boolean) => void;
  context: SidebarContext;
  setContext: (context: SidebarContext) => void;
}

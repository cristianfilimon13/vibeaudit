"use client";

import { useCallback, useEffect, useState } from "react";
import { CheckCheck, ChevronDown, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { toastGithubAccessRefusal } from "@/components/redesign/projects/disconnected-banner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type FindingStatus =
  | "OPEN"
  | "RESOLVED"
  | "FIXED"
  | "ACCEPTED_RISK"
  | "FALSE_POSITIVE";

type FindingStatusSummary = {
  visibleByStatus: Record<FindingStatus, number>;
  eligible: {
    markAllAsResolved: number;
    recheckResolved: number;
  };
};

type MarkResolvedResponse = {
  updated: number;
  summary: FindingStatusSummary;
};

type RecheckResponse = {
  checked: number;
  verified: number;
  regressed: number;
  partial: number;
  skipped: number;
  // Checks that gave no verdict. These findings keep their status.
  failed: number;
  results: { failed: boolean; reasoning: string }[];
  summary: FindingStatusSummary;
  // Set when the source is a git repository (re-checked at its last commit).
  notice?: string;
};

type ApiErrorResponse = {
  error?: string;
  // A machine-readable code next to a message, e.g. on a source error.
  code?: string;
};

interface BulkFindingActionsProps {
  runId: string;
  onCompleted?: () => void | Promise<void>;
  className?: string;
  /** False when the instance has no GitHub App: a refused re-check then offers no GitHub sign-in. */
  githubAppEnabled: boolean;
}

type PendingAction = "mark" | "recheck" | null;

export function BulkFindingActions({
  runId,
  onCompleted,
  className,
  githubAppEnabled,
}: BulkFindingActionsProps) {
  const [summary, setSummary] = useState<FindingStatusSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [markOpen, setMarkOpen] = useState(false);
  const [recheckOpen, setRecheckOpen] = useState(false);
  // The trigger sits in a section header, so results and errors of the two
  // actions arrive as toasts. Only a failed count load stays on the menu.
  const [summaryError, setSummaryError] = useState<string | null>(null);

  // A new run starts in the loading state again. React adjusts the state
  // during render here, so the effect below needs no synchronous reset.
  const [summaryRunId, setSummaryRunId] = useState(runId);
  if (summaryRunId !== runId) {
    setSummaryRunId(runId);
    setSummaryLoading(true);
  }

  // The state updates sit in promise callbacks, not after an `await`: the
  // effect calls this, and the react-hooks lint counts a setState after an
  // `await` as synchronous.
  const showSummary = useCallback(
    () =>
      fetch(`/api/runs/${runId}/findings/status-summary`)
        .then(async (res) => {
          if (!res.ok) {
            setSummaryError("Could not load finding counts.");
            return;
          }
          const data = (await res.json()) as FindingStatusSummary;
          setSummary(data);
          setSummaryError(null);
        })
        .catch(() => {
          setSummaryError("Could not load finding counts.");
        })
        .finally(() => {
          setSummaryLoading(false);
        }),
    [runId]
  );

  // A reload when a dialog opens.
  const fetchSummary = useCallback(() => {
    setSummaryLoading(true);
    return showSummary();
  }, [showSummary]);

  useEffect(() => {
    void showSummary();
  }, [showSummary]);

  const markEligible = summary?.eligible?.markAllAsResolved ?? 0;
  const recheckEligible = summary?.eligible?.recheckResolved ?? 0;
  const busy = pendingAction !== null;
  const markDisabled = busy || summaryLoading || markEligible === 0;
  const recheckDisabled = busy || summaryLoading || recheckEligible === 0;

  async function handleMarkResolved() {
    setPendingAction("mark");
    try {
      const res = await fetch(`/api/runs/${runId}/findings/mark-resolved`, {
        method: "POST",
      });
      const data = (await res.json().catch(() => null)) as MarkResolvedResponse | ApiErrorResponse | null;
      if (!res.ok || !data || isApiErrorResponse(data)) {
        const errorMessage = isApiErrorResponse(data) ? data.error : undefined;
        toast.error(errorMessage ?? "Could not mark findings resolved.");
        return;
      }
      setSummary(data.summary);
      toast.success(`${data.updated} ${data.updated === 1 ? "finding" : "findings"} ready to re-check`);
      setMarkOpen(false);
      await onCompleted?.();
    } catch {
      toast.error("Could not mark findings resolved.");
    } finally {
      setPendingAction(null);
    }
  }

  async function handleRecheckResolved() {
    setPendingAction("recheck");
    try {
      const res = await fetch(`/api/runs/${runId}/rescan`, { method: "POST" });
      const data = (await res.json().catch(() => null)) as RecheckResponse | ApiErrorResponse | null;
      if (!res.ok || !data || isApiErrorResponse(data)) {
        toastGithubAccessRefusal(
          isApiErrorResponse(data) ? data : null,
          "Could not re-check resolved findings.",
          { githubAppEnabled }
        );
        return;
      }
      setSummary(data.summary);
      // Findings reopened on a git source: the fix may be uncommitted. The
      // notice says why, so it stays on screen long enough to read.
      const notice = data.notice && data.regressed + data.partial > 0 ? data.notice : null;
      const counts = `${data.verified} fixed · ${data.regressed} reopened · ${data.partial} partial · ${data.skipped} skipped`;
      if (data.failed > 0) {
        const kept = data.failed === 1 ? "1 finding keeps its status." : `${data.failed} findings keep their status.`;
        const cause = data.results.find((result) => result.failed)?.reasoning;
        const showFailed = data.failed === data.checked ? toast.error : toast.warning;
        showFailed(`${counts} · ${data.failed} failed`, {
          description: [kept, cause, notice].filter(Boolean).join(" "),
          duration: 12_000,
        });
      } else {
        toast.success(counts, notice ? { description: notice, duration: 12_000 } : undefined);
      }
      setRecheckOpen(false);
      await onCompleted?.();
    } catch {
      toast.error("Could not re-check resolved findings.");
    } finally {
      setPendingAction(null);
    }
  }

  function openMarkDialog() {
    setMarkOpen(true);
    void fetchSummary();
  }

  function openRecheckDialog() {
    setRecheckOpen(true);
    void fetchSummary();
  }

  const markHelp = summaryError
    ? summaryError
    : summaryLoading
      ? "Loading visible findings"
      : markEligible === 0
        ? "No visible open findings"
        : `${markEligible} visible open ${markEligible === 1 ? "finding" : "findings"}`;
  const recheckHelp = summaryError
    ? summaryError
    : summaryLoading
      ? "Loading resolved findings"
      : recheckEligible === 0
        ? "Scans only resolved findings"
        : `${recheckEligible} resolved ${recheckEligible === 1 ? "finding" : "findings"} only`;

  return (
    <div className={className}>
      {/* modal={false}: a modal menu that opens a dialog from an item leaves
          pointer-events: none on the body after both close. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" aria-busy={busy}>
            {busy ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : null}
            {pendingAction === "mark"
              ? "Marking..."
              : pendingAction === "recheck"
                ? "Re-checking..."
                : "Bulk actions"}
            <ChevronDown aria-hidden="true" className="text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[280px]">
          <DropdownMenuItem disabled={markDisabled} onSelect={openMarkDialog}>
            <CheckCheck aria-hidden="true" className="mt-0.5" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium">Mark all as resolved</span>
              <span className="font-mono text-[10.5px] text-muted-foreground">{markHelp}</span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={recheckDisabled} onSelect={openRecheckDialog}>
            <RefreshCw aria-hidden="true" className="mt-0.5" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium">Re-check resolved</span>
              <span className="font-mono text-[10.5px] text-muted-foreground">{recheckHelp}</span>
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={markOpen} onOpenChange={setMarkOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Mark all as resolved?</DialogTitle>
            <DialogDescription>
              Visible open findings in this report will be marked as resolved. They stay visible,
              can be re-checked, verified findings become fixed, and findings that are still present
              reopen. A check that fails changes nothing.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setMarkOpen(false)}
              disabled={pendingAction === "mark"}
            >
              Cancel
            </Button>
            <Button onClick={handleMarkResolved} disabled={pendingAction === "mark" || summaryLoading || markEligible === 0}>
              {pendingAction === "mark" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Mark {markEligible} as resolved
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={recheckOpen} onOpenChange={setRecheckOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Re-check resolved findings?</DialogTitle>
            <DialogDescription>
              This scans only visible resolved findings in this report. It runs on the audit engine
              and may take a few minutes. On an API engine it spends tokens. On a CLI engine it uses
              the quota of the account the CLI is logged in to. Verified findings become fixed;
              findings that are still present reopen. A check that fails changes nothing.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setRecheckOpen(false)}
              disabled={pendingAction === "recheck"}
            >
              Cancel
            </Button>
            <Button onClick={handleRecheckResolved} disabled={pendingAction === "recheck" || summaryLoading || recheckEligible === 0}>
              {pendingAction === "recheck" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Re-check {recheckEligible} resolved
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function isApiErrorResponse(data: unknown): data is ApiErrorResponse {
  return Boolean(data && typeof data === "object" && "error" in data);
}

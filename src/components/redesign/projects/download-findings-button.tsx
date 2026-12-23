"use client";

import { useId, useRef, useState, type ComponentProps } from "react";
import { Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FormAlert } from "@/components/ui/form-alert";
import { EndpointDownloadError, triggerEndpointDownload } from "@/lib/audit-export";
import { DOMAIN_META } from "@/lib/domain-labels";
import { severityOrder, type SeverityCount, type SeverityLevel } from "@/lib/findings/grade";
import { cn } from "@/lib/utils";

const SEVERITY_LABELS: Record<SeverityLevel, string> = {
  CRITICAL: "Critical",
  HIGH: "High",
  MEDIUM: "Medium",
  LOW: "Low",
  INFO: "Info",
};

const SEVERITY_DOTS: Record<SeverityLevel, string> = {
  CRITICAL: "bg-severity-critical",
  HIGH: "bg-severity-high",
  MEDIUM: "bg-severity-medium",
  LOW: "bg-severity-low",
  INFO: "bg-severity-info",
};

type CountsState =
  | { state: "loading" }
  | { state: "loaded"; counts: SeverityCount }
  | { state: "failed" };

export interface DownloadFindingsButtonProps {
  // The completed run to export.
  runId: string;
  // Named in the dialog when the page does not make the run obvious.
  runNumber?: number | null;
  // One domain's Markdown report instead of the zip of every domain.
  domain?: string;
  // The audit of `domain` did not finish, so its report has no grade.
  notAudited?: boolean;
  // The run left domains out: the dialog says the archive lists those too.
  partialArchive?: boolean;
  label?: string;
  size?: ComponentProps<typeof Button>["size"];
  className?: string;
}

// Every findings download in the app: a dialog where you tick the severities
// to export. Each severity shows its count in the export, and a severity with
// 0 findings cannot be ticked. All available severities ticked is the full
// export: the zip of every domain, or with `domain` that domain's report.
export function DownloadFindingsButton({
  runId,
  runNumber,
  domain,
  notAudited = false,
  partialArchive = false,
  label = "Download findings",
  size = "sm",
  className,
}: DownloadFindingsButtonProps) {
  const runRef = runNumber != null ? `run #${runNumber}` : "this run";
  const domainLabel = domain ? (DOMAIN_META[domain]?.label ?? domain) : null;
  const [open, setOpen] = useState(false);
  const [counts, setCounts] = useState<CountsState>({ state: "loading" });
  const [selected, setSelected] = useState<ReadonlySet<SeverityLevel>>(
    () => new Set(severityOrder),
  );
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  // Only the latest counts request may write the state.
  const countsRequest = useRef(0);

  // Without counts (loading or failed), every severity stays available.
  const available =
    counts.state === "loaded"
      ? severityOrder.filter((severity) => counts.counts[severity] > 0)
      : [...severityOrder];
  const allSelected = available.every((severity) => selected.has(severity));
  const noneSelected = available.length > 0 && !available.some((severity) => selected.has(severity));

  async function loadCounts() {
    const request = ++countsRequest.current;
    setCounts({ state: "loading" });
    const next = await fetchSeverityCounts(runId, domain);
    if (request !== countsRequest.current) return;
    if (next) {
      setCounts({ state: "loaded", counts: next });
      setSelected((current) => new Set([...current].filter((severity) => next[severity] > 0)));
    } else {
      setCounts({ state: "failed" });
    }
  }

  function openDialog() {
    setSelected(new Set(severityOrder));
    setError(null);
    setOpen(true);
    void loadCounts();
  }

  function selectAll(checked: boolean) {
    setSelected(new Set(checked ? available : []));
    setError(null);
  }

  function selectSeverity(severity: SeverityLevel, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(severity);
      else next.delete(severity);
      return next;
    });
    setError(null);
  }

  async function download() {
    const picked = available.filter((severity) => selected.has(severity));
    const params: string[] = [];
    if (domain) params.push(`domain=${encodeURIComponent(domain)}`);
    if (!allSelected) params.push(`severity=${picked.join(",")}`);
    const query = params.length > 0 ? `?${params.join("&")}` : "";
    setDownloading(true);
    setError(null);
    try {
      await triggerEndpointDownload(`/api/runs/${runId}/export${query}`);
      setOpen(false);
    } catch (caught) {
      const scope = domainLabel ? `${domainLabel} findings` : "findings";
      setError(
        caught instanceof EndpointDownloadError && caught.status === 404
          ? `${capitalize(runRef)} has no ${scope} at the selected severities.`
          : "Download failed. Try again.",
      );
    } finally {
      setDownloading(false);
    }
  }

  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) setError(null);
  }

  return (
    <>
      <Button variant="outline" size={size} className={className} onClick={openDialog}>
        <Download />
        {label}
      </Button>

      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Download findings</DialogTitle>
            <DialogDescription>
              {domainLabel
                ? `The ${domainLabel} Markdown report from ${runRef}. ${
                    notAudited
                      ? "The audit of this domain did not finish, so the report has no grade."
                      : "It keeps the grade and the counts of the whole domain, even when you leave severities out."
                  }`
                : `One Markdown report per domain from ${runRef}, in a zip. ${
                    partialArchive ? "The report of an audited domain" : "Each report"
                  } keeps the grade and the counts of the whole domain, even when you leave severities out.`}
            </DialogDescription>
          </DialogHeader>

          {partialArchive && (
            <p className="text-sm">
              This audit is partial. The archive also includes the domains that were not audited.
            </p>
          )}

          <fieldset className="space-y-1">
            <legend className="sr-only">Severities to download</legend>
            <label
              className={cn(
                "flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm font-medium",
                available.length > 0 ? "cursor-pointer hover:bg-muted/60" : "text-muted-foreground",
              )}
            >
              <input
                type="checkbox"
                checked={allSelected}
                disabled={available.length === 0}
                ref={(element) => {
                  if (element) element.indeterminate = !allSelected && !noneSelected;
                }}
                onChange={(event) => selectAll(event.target.checked)}
                className="size-4 accent-foreground"
              />
              All
            </label>
            <div className="space-y-1 border-t pt-1">
              {severityOrder.map((severity) => {
                const count = counts.state === "loaded" ? counts.counts[severity] : null;
                const disabled = count === 0;
                return (
                  <label
                    key={severity}
                    className={cn(
                      "flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm",
                      disabled ? "text-muted-foreground" : "cursor-pointer hover:bg-muted/60",
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={!disabled && selected.has(severity)}
                      disabled={disabled}
                      aria-label={
                        count === null
                          ? SEVERITY_LABELS[severity]
                          : `${SEVERITY_LABELS[severity]} (${count} ${count === 1 ? "finding" : "findings"})`
                      }
                      onChange={(event) => selectSeverity(severity, event.target.checked)}
                      className="size-4 accent-foreground"
                    />
                    <span
                      aria-hidden="true"
                      className={cn("size-2 rounded-full", SEVERITY_DOTS[severity], disabled && "opacity-40")}
                    />
                    <span className="flex-1">{SEVERITY_LABELS[severity]}</span>
                    <span
                      aria-hidden="true"
                      className="font-mono text-xs tabular-nums text-muted-foreground"
                    >
                      {count === null ? (counts.state === "loading" ? "…" : "") : count}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <p className="text-xs text-muted-foreground">
            {counts.state === "failed"
              ? "Couldn't load the counts. Every severity stays available."
              : "Counts cover every finding in the report: fixed, resolved and accepted risk included. They can be higher than the active-finding counts on the dashboards."}
          </p>

          <FormAlert id={errorId} className="text-xs">
            {error}
          </FormAlert>

          <DialogFooter>
            <Button variant="outline" onClick={() => changeOpen(false)} disabled={downloading}>
              Cancel
            </Button>
            <Button onClick={download} disabled={noneSelected || downloading}>
              {downloading ? <Loader2 className="animate-spin" /> : <Download />}
              Download
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// The severity counts of the run's export (or of one domain's report), or
// null when they did not load.
async function fetchSeverityCounts(
  runId: string,
  domain: string | undefined,
): Promise<SeverityCount | null> {
  const query = domain ? `?domain=${encodeURIComponent(domain)}` : "";
  try {
    const res = await fetch(`/api/runs/${runId}/export/severity-counts${query}`);
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return isSeverityCountBody(body) ? body.counts : null;
  } catch {
    // A network error: the dialog says the counts are missing and keeps working.
    return null;
  }
}

function isSeverityCountBody(body: unknown): body is { counts: SeverityCount } {
  if (!body || typeof body !== "object" || !("counts" in body)) return false;
  const counts = (body as { counts: unknown }).counts;
  return (
    !!counts &&
    typeof counts === "object" &&
    severityOrder.every(
      (severity) => typeof (counts as Record<string, unknown>)[severity] === "number",
    )
  );
}

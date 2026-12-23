"use client";

import { Folder, Play, AlertTriangle } from "lucide-react";
import { BigSeverityBar } from "@/components/redesign/primitives/severity-bar";
import type { SeverityCounts } from "@/lib/redesign/severity";

function Sparkline({ data }: { data: Array<{ date: string; count: number }> }) {
  if (data.length < 2) return null;

  const max = Math.max(...data.map((d) => d.count), 1);
  const W = 240;
  const H = 40;
  const padX = 2;
  const padY = 4;

  const points = data
    .map((d, i) => {
      const x = padX + (i / (data.length - 1)) * (W - 2 * padX);
      const y = padY + (1 - d.count / max) * (H - 2 * padY);
      return `${x},${y}`;
    })
    .join(" ");

  const months = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  // The API keys a day as a UTC date ("2026-11-20"), so the label reads the UTC
  // day. The local day is the day before in any zone west of UTC.
  const fmt = (iso: string) => {
    const d = new Date(iso);
    return `${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
  };

  return (
    <div className="mt-3">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        aria-hidden="true"
        className="w-full"
        style={{ height: 40 }}
      >
        <polyline
          points={points}
          fill="none"
          stroke="var(--color-amber-500)"
          strokeWidth="1.5"
          strokeOpacity="0.6"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </svg>
      <table className="sr-only">
        <caption>Runs per day</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Runs</th>
          </tr>
        </thead>
        <tbody>
          {data.map((day) => (
            <tr key={day.date}>
              <td>{fmt(day.date)}</td>
              <td>{`${day.count} ${day.count === 1 ? "run" : "runs"}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-1 flex justify-between font-mono text-[10px] text-muted-foreground">
        <span>{fmt(data[0].date)}</span>
        <span>runs / day</span>
        <span>{fmt(data[data.length - 1].date)}</span>
      </div>
    </div>
  );
}

function CardIcon({ icon: Icon }: { icon: React.ComponentType<{ className?: string }> }) {
  return (
    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-500/10">
      <Icon className="h-4 w-4 text-amber-500" />
    </div>
  );
}

export interface DashboardStats {
  projects: number;
  newProjectCount: number;
  activeProjectCount: number;
  projectNames: string[];
  runs: number;
  runsPerDay: Array<{ date: string; count: number }>;
  openFindings: number;
  openFindingsVsLastWeek: number;
  openFindingsBySeverity: {
    CRITICAL: number;
    HIGH: number;
    MEDIUM: number;
    LOW: number;
    INFO: number;
  };
}

export function StatsCards({ stats }: { stats: DashboardStats }) {
  const sev = stats.openFindingsBySeverity;

  const openFindingsSeverityCounts: SeverityCounts = {
    CRITICAL: sev.CRITICAL,
    HIGH: sev.HIGH,
    MEDIUM: sev.MEDIUM,
    LOW: sev.LOW,
    INFO: sev.INFO,
  };

  const vsAbs = Math.abs(stats.openFindingsVsLastWeek);
  const vsSign = stats.openFindingsVsLastWeek >= 0 ? "▲" : "▼";
  const vsGood = stats.openFindingsVsLastWeek <= 0;

  return (
    <div className="grid gap-4 md:grid-cols-3">
      {/* Projects */}
      <div className="rounded-[12px] border bg-card p-5">
        <div className="flex items-start justify-between">
          <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
            Projects
          </span>
          <CardIcon icon={Folder} />
        </div>
        <div className="mt-3 flex items-baseline gap-2">
          <span className="text-[56px] font-bold leading-none tracking-tight">
            {stats.projects}
          </span>
          <span className="font-mono text-[11px] text-muted-foreground">
            · {stats.newProjectCount} new · {stats.activeProjectCount} active
          </span>
        </div>
        {stats.projectNames.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-1.5">
            {stats.projectNames.slice(0, 10).map((name) => (
              <span
                key={name}
                className="rounded-[4px] border border-border px-2 py-0.5 font-mono text-[10px] text-muted-foreground"
              >
                {name}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Audit Runs */}
      <div className="rounded-[12px] border bg-card p-5">
        <div className="flex items-start justify-between">
          <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
            Audit Runs
          </span>
          <CardIcon icon={Play} />
        </div>
        <div className="mt-3 flex items-baseline gap-2">
          <span className="text-[56px] font-bold leading-none tracking-tight">
            {stats.runs}
          </span>
          <span className="font-mono text-[11px] text-muted-foreground">· 14 days</span>
        </div>
        <Sparkline data={stats.runsPerDay} />
      </div>

      {/* Open Findings */}
      <div className="rounded-[12px] border bg-card p-5">
        <div className="flex items-start justify-between">
          <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
            Open Findings
          </span>
          <CardIcon icon={AlertTriangle} />
        </div>
        <div className="mt-3 flex items-baseline gap-2">
          <span className="text-[56px] font-bold leading-none tracking-tight">
            {stats.openFindings.toLocaleString()}
          </span>
          {vsAbs > 0 && (
            <span
	              className={`font-mono text-[11px] ${vsGood ? "text-ink-700 dark:text-ink-200" : "text-severity-critical"}`}
            >
              {vsSign} {vsAbs} vs last week
            </span>
          )}
        </div>
        <div className="mt-4">
          <BigSeverityBar counts={openFindingsSeverityCounts} height={11} />
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10px] text-muted-foreground">
            {sev.CRITICAL > 0 && (
              <span className="flex items-center gap-1">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-severity-critical" />
                {sev.CRITICAL} crit
              </span>
            )}
            {sev.HIGH > 0 && (
              <span className="flex items-center gap-1">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-severity-high" />
                {sev.HIGH} high
              </span>
            )}
            {sev.MEDIUM > 0 && (
              <span className="flex items-center gap-1">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-severity-medium" />
                {sev.MEDIUM} med
              </span>
            )}
            {sev.LOW > 0 && (
              <span className="flex items-center gap-1">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-severity-low" />
                {sev.LOW} low
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

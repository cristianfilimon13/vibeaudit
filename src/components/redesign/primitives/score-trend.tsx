import type { AuditRefinementStatus } from "@/generated/prisma";
import { RefinementBadge } from "@/components/redesign/primitives/refinement-badge";
import { gradeColors, ink } from "@/lib/redesign/tokens";

export interface ScoreTrendRun {
  id: string;
  runNumber: number;
  /** Null for a partial run: it has no overall score, so the trend has a gap there. */
  score: number | null;
  label?: string;
}

export interface ScoreTrendProps {
  runs: ScoreTrendRun[];
  maxRuns?: number;
  /** Shown with no runs, when "No runs yet" would not be true. */
  emptyMessage?: string;
  partialRefinementRunIds?: Set<string>;
  refinementStatusByRunId?: Map<string, AuditRefinementStatus | null>;
}

const width = 560;
const height = 220;
const pad = 28;
const baseline = height - pad;

const PARTIAL_LABEL = "Partial audit";
// Half the drawn width of the label (13 mono characters at 9px), so a gap on the
// first or the last run keeps its label inside the drawing.
const PARTIAL_LABEL_HALF = 36;
const NO_SCORE_MESSAGE = "No score to plot yet. A partial audit has no overall score.";

interface TrendPoint {
  x: number;
  run: ScoreTrendRun;
}
interface ScoredPoint extends TrendPoint {
  y: number;
  score: number;
}

/** The runs in order, cut into stretches with a score and gaps without one. */
type TrendStretch =
  | { kind: "scored"; points: ScoredPoint[] }
  | { kind: "gap"; points: TrendPoint[] };

function trendStretches(runs: ScoreTrendRun[]): TrendStretch[] {
  const xStep = (width - pad * 2) / (runs.length - 1);
  const stretches: TrendStretch[] = [];
  runs.forEach((run, index) => {
    const x = pad + index * xStep;
    const current = stretches[stretches.length - 1];
    if (run.score === null) {
      if (current?.kind === "gap") current.points.push({ x, run });
      else stretches.push({ kind: "gap", points: [{ x, run }] });
      return;
    }
    const y = baseline - (Math.max(0, Math.min(100, run.score)) / 100) * (height - pad * 2);
    const point = { x, y, run, score: run.score };
    if (current?.kind === "scored") current.points.push(point);
    else stretches.push({ kind: "scored", points: [point] });
  });
  return stretches;
}

/** Null when no run has a score. A run without a score counts in none of the numbers. */
export function scoreTrendStats(runs: ScoreTrendRun[]) {
  const scores = runs.flatMap((run) => (run.score === null ? [] : [run.score]));
  if (scores.length === 0) return null;
  return {
    best: Math.max(...scores),
    worst: Math.min(...scores),
    avg: Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length),
  };
}

export function ScoreTrend({
  runs,
  maxRuns = 14,
  emptyMessage = "No runs yet",
  partialRefinementRunIds,
  refinementStatusByRunId,
}: ScoreTrendProps) {
  const visible = runs.slice(-maxRuns);
  const stats = scoreTrendStats(visible);

  if (visible.length === 0) return <EmptyTrend>{emptyMessage}</EmptyTrend>;
  // One run has no evolution to plot: a single point would read as a trend.
  if (stats && visible.length === 1) {
    return (
      <EmptyTrend>One run so far. The score evolution starts with the second run.</EmptyTrend>
    );
  }

  const runDetails = (
    <>
      <RunTable runs={visible} />
      <RefinementBadges
        runs={visible}
        partialRefinementRunIds={partialRefinementRunIds}
        refinementStatusByRunId={refinementStatusByRunId}
      />
    </>
  );
  if (visible.length === 1) {
    return (
      <div>
        <EmptyTrend>{NO_SCORE_MESSAGE}</EmptyTrend>
        {runDetails}
      </div>
    );
  }

  const stretches = trendStretches(visible);
  const segments = stretches.filter((stretch) => stretch.kind === "scored");
  const gaps = stretches.filter((stretch) => stretch.kind === "gap");
  const lastStretch = stretches[stretches.length - 1];
  // A partial last run has no score, and an older score is not the last one.
  const last =
    lastStretch.kind === "scored" ? lastStretch.points[lastStretch.points.length - 1] : null;

  return (
    <div data-testid="score-trend">
      {!stats && <p className="mb-2 text-sm text-muted-foreground">{NO_SCORE_MESSAGE}</p>}
      {/* The drawing is for sighted users; `RunTable` carries the same runs and
          scores for a screen reader. */}
      <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} className="h-[220px] w-full">
        {/* grid lines at grade thresholds */}
        {[60, 70, 80, 90].map((threshold) => {
          const y = height - pad - (threshold / 100) * (height - pad * 2);
          const grade = threshold === 90 ? "A" : threshold === 80 ? "B" : threshold === 70 ? "C" : "D";
          return (
            <g key={threshold}>
              <line
                x1={pad}
                x2={width - pad}
                y1={y}
                y2={y}
                stroke={gradeColors[grade]}
                strokeOpacity="0.28"
                strokeDasharray="2 4"
              />
              <text
                x={4}
                y={y + 3}
                className="fill-muted-foreground font-mono text-[10px]"
              >
                {grade}
              </text>
            </g>
          );
        })}
        {/* x-axis baseline */}
        <line
          x1={pad}
          x2={width - pad}
          y1={baseline}
          y2={baseline}
          stroke={ink[300]}
          strokeOpacity="0.5"
        />
        {/* one line and area per stretch of runs with a score */}
        {segments.map(({ points }) => (
          <g key={points[0].run.id} data-testid="score-trend-segment">
            {points.length > 1 && (
              <>
                <polygon
                  points={[
                    `${points[0].x},${baseline}`,
                    ...points.map((point) => `${point.x},${point.y}`),
                    `${points[points.length - 1].x},${baseline}`,
                  ].join(" ")}
                  fill="var(--amber-500)"
                  fillOpacity="0.12"
                />
                <path
                  d={points
                    .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`)
                    .join(" ")}
                  fill="none"
                  stroke="var(--amber-500)"
                  strokeWidth="2.25"
                />
              </>
            )}
            {points.map((point) => (
              <circle
                key={point.run.id}
                cx={point.x}
                cy={point.y}
                r="3"
                fill="var(--amber-500)"
                stroke="white"
                strokeWidth="1"
              >
                <title>{runTitle(point.run, String(point.score))}</title>
              </circle>
            ))}
          </g>
        ))}
        {/* gaps: partial runs, one label for runs next to each other */}
        {gaps.map(({ points }) => {
          const middle = (points[0].x + points[points.length - 1].x) / 2;
          return (
            <g key={points[0].run.id} data-testid="score-trend-gap">
              {points.map((point) => (
                <line
                  key={point.run.id}
                  x1={point.x}
                  x2={point.x}
                  y1={pad}
                  y2={baseline}
                  stroke={ink[300]}
                  strokeDasharray="3 4"
                >
                  <title>{runTitle(point.run, PARTIAL_LABEL)}</title>
                </line>
              ))}
              <text
                x={Math.max(PARTIAL_LABEL_HALF, Math.min(width - PARTIAL_LABEL_HALF, middle))}
                y={baseline + 25}
                textAnchor="middle"
                className="fill-muted-foreground font-mono text-[9px]"
              >
                {PARTIAL_LABEL}
              </text>
            </g>
          );
        })}
        {/* x-axis run number labels */}
        {stretches
          .flatMap<TrendPoint>((stretch) => stretch.points)
          .map((point) => (
            <text
              key={`label-${point.run.id}`}
              x={point.x}
              y={baseline + 14}
              textAnchor="middle"
              className="fill-muted-foreground font-mono text-[9px]"
            >
              #{point.run.runNumber}
            </text>
          ))}
        {/* callout on last point */}
        {last && (() => {
          const calloutW = 70;
          const calloutH = 18;
          const cx = Math.min(last.x + 8, width - pad - calloutW);
          const cy = Math.max(last.y - calloutH - 4, 4);
          return (
            <g>
              <rect
                x={cx}
                y={cy}
                width={calloutW}
                height={calloutH}
                rx="3"
                fill="var(--amber-500)"
              />
              <text
                x={cx + calloutW / 2}
                y={cy + calloutH / 2 + 3}
                textAnchor="middle"
                // ink-1000, not white: white on amber-500 is 2.86:1 at 10px.
                className="fill-ink-1000 font-mono text-[10px] font-semibold"
              >
                {last.score} · last
              </text>
            </g>
          );
        })()}
      </svg>
      {/* The drawing shrinks with the screen, and its labels with it. */}
      {gaps.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          <span
            aria-hidden="true"
            className="mr-2 inline-block h-3 border-l border-dashed border-ink-400 align-middle"
          />
          Dashed line: a partial audit, with no overall score.
        </p>
      )}
      {runDetails}
      {stats && (
        <div className="mt-2 grid grid-cols-3 divide-x divide-border rounded-[8px] border border-border">
          <Stat label="Best" value={stats.best} />
          <Stat label="Worst" value={stats.worst} />
          <Stat label="Avg" value={stats.avg} />
        </div>
      )}
    </div>
  );
}

function EmptyTrend({ children }: { children: string }) {
  return (
    <div className="flex h-[260px] items-center justify-center rounded-[12px] border border-dashed px-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

/** The runs and their scores for a screen reader: the drawing is hidden from it. */
function RunTable({ runs }: { runs: ScoreTrendRun[] }) {
  return (
    <table className="sr-only">
      <caption>Score trend by run</caption>
      <thead>
        <tr>
          <th scope="col">Run</th>
          <th scope="col">Score</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <tr key={run.id}>
            <td>{`Run #${run.runNumber}${run.label ? ` · ${run.label}` : ""}`}</td>
            <td>{run.score === null ? PARTIAL_LABEL : `${run.score}/100`}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RefinementBadges({
  runs,
  partialRefinementRunIds,
  refinementStatusByRunId,
}: Pick<ScoreTrendProps, "runs" | "partialRefinementRunIds" | "refinementStatusByRunId">) {
  const badged = runs.filter(
    (run) => partialRefinementRunIds?.has(run.id) || refinementStatusByRunId?.has(run.id)
  );
  if (badged.length === 0) return null;

  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {badged.map((run) => (
        <div
          key={run.id}
          className="inline-flex items-center gap-2"
          data-testid={`score-trend-refinement-${run.id}`}
        >
          <span className="font-mono text-[10px] text-muted-foreground">#{run.runNumber}</span>
          <RefinementBadge
            status={
              refinementStatusByRunId?.has(run.id)
                ? refinementStatusByRunId.get(run.id) ?? null
                : "PARTIAL_FAILED"
            }
          />
        </div>
      ))}
    </div>
  );
}

function runTitle(run: ScoreTrendRun, value: string): string {
  return `Run #${run.runNumber}: ${value}${run.label ? ` · ${run.label}` : ""}`;
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="px-3 py-2 text-center">
      <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </div>
      <div className="mt-0.5 font-mono text-base font-semibold">{value}</div>
    </div>
  );
}

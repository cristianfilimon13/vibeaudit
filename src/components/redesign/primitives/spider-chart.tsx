import { ink } from "@/lib/redesign/tokens";
import { scoreToGrade } from "@/lib/redesign/severity";

export interface SpiderChartAxis {
  id: string;
  label: string;
  score: number;
}

export interface SpiderChartProps {
  current: SpiderChartAxis[];
  previous?: SpiderChartAxis[];
  compare?: boolean;
  /** The overall score. Null draws the chart without the label in the center. */
  score: number | null;
  grade?: string | null;
}

const size = 420;
const center = size / 2;
const radius = 142;

export function spiderPoints(items: SpiderChartAxis[]) {
  return items
    .slice(0, 16)
    .map((item, index, arr) => {
      const angle = -Math.PI / 2 + (index / arr.length) * Math.PI * 2;
      const clamped = Math.max(0, Math.min(100, item.score));
      const r = (clamped / 100) * radius;
      // With an odd number of axes two labels share the bottom, too close for
      // two long names on one line: the second one drops by a line.
      const labelDrop = arr.length % 2 === 1 && index === Math.ceil(arr.length / 2) ? 12 : 0;
      return {
        x: center + Math.cos(angle) * r,
        y: center + Math.sin(angle) * r,
        axisX: center + Math.cos(angle) * radius,
        axisY: center + Math.sin(angle) * radius,
        labelX: center + Math.cos(angle) * (radius + 30),
        labelY: center + Math.sin(angle) * (radius + 30) + labelDrop,
        item,
      };
    });
}

function toPolygon(items: SpiderChartAxis[]) {
  return spiderPoints(items)
    .map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`)
    .join(" ");
}

function truncate(label: string) {
  return label.length > 14 ? `${label.slice(0, 13)}…` : label;
}

export function SpiderChart({
  current,
  previous,
  compare = false,
  score,
  grade,
}: SpiderChartProps) {
  const axes = current.slice(0, 16);

  if (axes.length === 0) {
    return (
      <div className="flex h-[420px] items-center justify-center rounded-[12px] border border-dashed text-sm text-muted-foreground">
        No domain scores yet
      </div>
    );
  }

  const showPrevious = compare && previous && previous.length > 0;

  return (
    <div className="flex w-full min-w-0 flex-col items-center gap-3">
      <div className="relative h-[420px] w-full min-w-0">
        <svg
          viewBox={`0 0 ${size} ${size}`}
          className="h-full w-full overflow-visible"
          aria-hidden="true"
        >
          {/* concentric grid 25/50/75/100 */}
          {[0.25, 0.5, 0.75, 1].map((scale) => (
            <circle
              key={scale}
              cx={center}
              cy={center}
              r={radius * scale}
              fill="none"
              stroke={ink[300]}
              strokeOpacity={scale === 1 ? 0.55 : 0.3}
            />
          ))}
          {/* axes + mono labels */}
          {spiderPoints(axes).map((point) => (
            <g key={point.item.id}>
              <line
                x1={center}
                y1={center}
                x2={point.axisX}
                y2={point.axisY}
                stroke={ink[300]}
                strokeOpacity="0.4"
              />
              <text
                x={point.labelX}
                y={point.labelY}
                textAnchor="middle"
                dominantBaseline="middle"
                className="fill-muted-foreground font-mono text-[10px] uppercase tracking-[0.04em]"
              >
                <title>{point.item.label}</title>
                {truncate(point.item.label)}
              </text>
            </g>
          ))}
          {/* previous (dashed overlay) */}
          {showPrevious && (
            <polygon
              points={toPolygon(previous!)}
              fill="none"
              stroke={ink[500]}
              strokeWidth="1.75"
              strokeDasharray="4 4"
              data-testid="previous-series"
            />
          )}
          {/* current (filled amber) */}
          <polygon
            points={toPolygon(axes)}
            className="fill-amber-500/[0.15] stroke-amber-500"
            strokeWidth="2.5"
            data-testid="current-series"
          />
        </svg>
        <table className="sr-only">
          <caption>Domain score spider chart</caption>
          <thead>
            <tr>
              <th scope="col">Domain</th>
              <th scope="col">Score</th>
            </tr>
          </thead>
          <tbody>
            {axes.map((axis) => (
              <tr key={axis.id}>
                <td>{axis.label}</td>
                <td>{axis.score}/100</td>
              </tr>
            ))}
          </tbody>
        </table>
        {score !== null && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="rounded-[999px] border border-border bg-background/90 px-4 py-2 text-center shadow-[var(--e-toggle-thumb)]">
              <div className="font-mono text-lg font-semibold">
                {(grade?.[0] ?? scoreToGrade(score)).toUpperCase()} · {score}/100
              </div>
            </div>
          </div>
        )}
      </div>
      {/* legend */}
      <div className="flex items-center gap-5 font-mono text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-[2px] w-5 rounded-[1px] bg-amber-500" />
          <span>current</span>
        </span>
        {showPrevious && (
          <span className="inline-flex items-center gap-1.5">
            <svg width="20" height="2" viewBox="0 0 20 2" aria-hidden>
              <line
                x1="0"
                y1="1"
                x2="20"
                y2="1"
                stroke={ink[500]}
                strokeWidth="1.5"
                strokeDasharray="4 3"
              />
            </svg>
            <span>previous</span>
          </span>
        )}
      </div>
    </div>
  );
}

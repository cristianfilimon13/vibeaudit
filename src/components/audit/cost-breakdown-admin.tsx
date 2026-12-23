"use client";

import { formatCost, formatTokens } from "@/lib/usage/format";
import { kindLabel } from "@/lib/usage/kind-labels";

export interface CostBreakdownAdminData {
  byKind: Array<{
    kind: string;
    costUsd: number;
    tokens: number;
    calls: number;
  }>;
  lostWork: {
    costUsd: number;
    tokens: number;
    calls: number;
  };
}

export function CostBreakdownAdmin({
  breakdown,
}: {
  breakdown?: CostBreakdownAdminData | null;
}) {
  if (!breakdown) return null;

  const lost = breakdown.lostWork;

  // The body of the run page's "Cost breakdown" section (admin only).
  return (
    <div>
      <table className="w-full text-[13px]">
        <thead className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
          <tr>
            <th className="pb-2 text-left font-medium">Kind</th>
            <th className="pb-2 text-right font-medium">Cost</th>
            <th className="pb-2 text-right font-medium">Tokens</th>
            <th className="pb-2 text-right font-medium">Calls</th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {breakdown.byKind.map((row) => (
            <tr key={row.kind} className="border-t border-border/60">
              <td className="py-[9px] pr-2">{kindLabel(row.kind)}</td>
              <td className="py-[9px] text-right font-mono text-[12px]">{formatCost(row.costUsd)}</td>
              <td className="py-[9px] text-right font-mono text-[12px]">{formatTokens(row.tokens)}</td>
              <td className="py-[9px] text-right font-mono text-[12px]">{row.calls}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-3 border-t border-border/60 pt-3 text-[12px]">
        {lost.calls > 0 ? (
          <>
            <p>
              <span className="font-medium">Lost work (retries)</span>
              <span className="font-mono text-[11px] text-muted-foreground">
                {" "}
                · {formatCost(lost.costUsd)} · {formatTokens(lost.tokens)} tokens · {lost.calls}{" "}
                {lost.calls === 1 ? "call" : "calls"}
              </span>
            </p>
            <p className="mt-0.5 text-muted-foreground">
              Included in the categories above, not additive.
            </p>
          </>
        ) : (
          <p className="text-muted-foreground">No work lost to retries.</p>
        )}
      </div>
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";

interface EstimatePayload {
  usdEstimate: number;
  usdLow: number;
  usdHigh: number;
  /** null: a new project gets no 30-day cap unless the user sets one. */
  defaultCapUsd: number | null;
}

interface AdvancedValues {
  monthlyUsdCap: string;
  useByok: boolean;
}

type EstimateState =
  | { status: "loading" }
  | { status: "ready"; payload: EstimatePayload }
  | { status: "error" };

/**
 * The estimate URL: the default engine, or the engine and model Save & run would
 * use. A BYOK project says so: on an Anthropic deployment it needs no instance key.
 */
function estimateUrl(engine: string | undefined, engineModel: string | undefined, useByok: boolean): string {
  const query = new URLSearchParams();
  if (engine) query.set("engine", engine);
  if (engine === "openrouter" && engineModel) query.set("engineModel", engineModel);
  if (useByok) query.set("useByok", "true");
  const search = query.toString();
  return search ? `/api/audit/estimate-default?${search}` : "/api/audit/estimate-default";
}

export function AdvancedSection({
  values,
  onChange,
  engine,
  engineModel,
}: {
  values: AdvancedValues;
  onChange: (patch: Partial<AdvancedValues>) => void;
  /** The engine the wizard picked for Save & run. Unset: the default engine. */
  engine?: string;
  engineModel?: string;
}) {
  const url = estimateUrl(engine, engineModel, values.useByok);
  // The answer keeps the URL it is for. When the engine changes, the old answer
  // no longer matches and the section reads "loading" until the new one lands.
  const [answer, setAnswer] = useState<{ url: string; state: EstimateState } | null>(null);
  const estimate: EstimateState =
    answer?.url === url ? answer.state : { status: "loading" };

  useEffect(() => {
    let active = true;
    void fetch(url)
      .then(async (res) => {
        if (!active) return;
        if (!res.ok) {
          setAnswer({ url, state: { status: "error" } });
          return;
        }
        const data = (await res.json()) as EstimatePayload;
        if (active) setAnswer({ url, state: { status: "ready", payload: data } });
      })
      .catch(() => {
        if (active) setAnswer({ url, state: { status: "error" } });
      });
    return () => {
      active = false;
    };
  }, [url]);

  const ready = estimate.status === "ready" ? estimate.payload : null;
  // A typed cap wins, like the submit. A $0 cap is still a cap: the server
  // enforces it. Only null (no typed cap and no instance default) is "none".
  const typedCap = values.monthlyUsdCap === "" ? Number.NaN : Number(values.monthlyUsdCap);
  const effectiveCap = Number.isFinite(typedCap) ? typedCap : (ready?.defaultCapUsd ?? null);
  const capLabel = effectiveCap === null ? "none" : `$${effectiveCap.toFixed(2)}`;
  const exceeds = Boolean(ready && effectiveCap !== null && ready.usdEstimate > effectiveCap);

  return (
    <details className="rounded-[12px] border bg-card">
      <summary className="cursor-pointer list-none px-4 py-3 font-medium">Advanced</summary>
      <div className="border-t px-4 py-4">
        {estimate.status === "loading" && (
          <p className="text-sm text-muted-foreground">Loading estimate…</p>
        )}
        {estimate.status === "error" && (
          <p className="text-sm text-muted-foreground">
            Couldn&apos;t load the cost estimate. You can still tweak the cap below.
          </p>
        )}
        {ready && (
          <p className="text-sm text-muted-foreground">
            {`Estimated audit: ~$${ready.usdLow.toFixed(2)}–$${ready.usdHigh.toFixed(2)} · 30-day cap: ${capLabel}`}
          </p>
        )}
        {/* The cap field changes this line as the user types. The live region
            stays mounted, so a screen reader reads the text when it appears. */}
        <div role="status">
          {exceeds && (
            <p className="mt-2 text-sm font-medium text-red-700 dark:text-red-400">
              Estimate is above your 30-day cap. Raise the cap or use BYOK.
            </p>
          )}
        </div>
        <div className="mt-4 grid gap-4">
          <label htmlFor="monthly-usd-cap" className="grid gap-2">
            <span className="text-sm font-medium">30-day cap override</span>
            <Input
              id="monthly-usd-cap"
              type="number"
              min="0"
              step="0.01"
              value={values.monthlyUsdCap}
              onChange={(event) => onChange({ monthlyUsdCap: event.target.value })}
            />
          </label>
          <label className="flex items-center justify-between rounded-[10px] border px-3 py-3">
            <span className="text-sm font-medium">Use your own Anthropic key</span>
            <input
              type="checkbox"
              checked={values.useByok}
              onChange={(event) => onChange({ useByok: event.target.checked })}
              aria-label="Use your own Anthropic key"
            />
          </label>
        </div>
      </div>
    </details>
  );
}

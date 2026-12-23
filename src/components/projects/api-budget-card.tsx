"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Separator } from "@/components/ui/separator";
import { kindLabel } from "@/lib/usage/kind-labels";
import { isCliEngine, type AuditEngine } from "@/lib/audit/engine-helpers";
import { AUDIT_ENGINE_DISPLAY_LABELS } from "@/lib/audit/engine-labels";

interface BreakdownRow {
  kind: string;
  cost: number;
  tokens: number;
  callCount: number;
}

interface UsagePayload {
  currentSpend: number;
  effectiveCap: number | null;
  monthlyUsdCap: number | null;
  cycleStart: string;
  cycleEnd: string;
  percent: number;
  breakdown: BreakdownRow[];
  capAlertThreshold: number;
  override: { extraUsd: number; expiresAt: string } | null;
  // The instance's audit engine. A CLI engine runs on a subscription and
  // records $0, so the card says why the spend does not move.
  engine: AuditEngine;
}

interface ApiBudgetCardProps {
  projectId: string;
  isSuperAdmin?: boolean;
}

function formatDateUtc(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export function ApiBudgetCard({ projectId, isSuperAdmin }: ApiBudgetCardProps) {
  const [data, setData] = useState<UsagePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [capInput, setCapInput] = useState<string>("");
  const [thresholdInput, setThresholdInput] = useState<number>(80);
  const [saving, setSaving] = useState(false);
  const [overrideInput, setOverrideInput] = useState<string>("");
  const [granting, setGranting] = useState(false);
  const capDirty = useRef(false);

  const fetchUsage = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${projectId}/usage`);
      if (!res.ok) return;
      const payload: UsagePayload = await res.json();
      setData(payload);
      if (!capDirty.current) {
        setCapInput(
          payload.monthlyUsdCap === null ? "" : payload.monthlyUsdCap.toString()
        );
        setThresholdInput(payload.capAlertThreshold);
      }
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    fetchUsage();
    const interval = setInterval(fetchUsage, 30_000);
    return () => clearInterval(interval);
  }, [fetchUsage]);

  async function handleSaveCap() {
    setSaving(true);
    try {
      const trimmed = capInput.trim();
      const monthlyUsdCap = trimmed === "" ? null : Number(trimmed);
      if (monthlyUsdCap !== null && (Number.isNaN(monthlyUsdCap) || monthlyUsdCap < 0)) {
        toast.error("Cap must be a non-negative number or empty");
        return;
      }

      const res = await fetch(`/api/projects/${projectId}/usage/cap`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          monthlyUsdCap,
          capAlertThreshold: thresholdInput,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast.error(err.error ?? "Failed to save cap");
        return;
      }
      capDirty.current = false;
      toast.success("Budget settings saved");
      await fetchUsage();
    } finally {
      setSaving(false);
    }
  }

  function handleRemoveCap() {
    setCapInput("");
    capDirty.current = true;
  }

  async function handleGrantOverride() {
    const extraUsd = Number(overrideInput.trim());
    if (Number.isNaN(extraUsd) || extraUsd < 0.01) {
      toast.error("Extra budget must be at least $0.01");
      return;
    }
    setGranting(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/usage/override`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extraUsd }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast.error(err.error ?? "Failed to grant override");
        return;
      }
      toast.success(`Granted +$${extraUsd.toFixed(2)} for current cycle`);
      setOverrideInput("");
      await fetchUsage();
    } finally {
      setGranting(false);
    }
  }

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>API Budget</CardTitle>
        </CardHeader>
        <CardContent>
          <div role="status" aria-label="Loading API budget">
            <div aria-hidden="true" className="h-32 animate-pulse rounded bg-muted" />
          </div>
        </CardContent>
      </Card>
    );
  }

  if (!data) return null;

  const isUnlimited = data.effectiveCap === null;
  const isOverLimit = !isUnlimited && data.currentSpend > (data.effectiveCap ?? 0);
  const isNearLimit =
    !isUnlimited && !isOverLimit && data.percent >= data.capAlertThreshold;
  const percentClamped = Math.min(100, Math.max(0, data.percent));

  const barColor = isOverLimit
    ? "bg-red-500"
    : isNearLimit
      ? "bg-amber-500"
      : isUnlimited
        ? "bg-muted-foreground/40"
        : "bg-green-500";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span>API Budget</span>
          {isOverLimit && <Badge variant="destructive">Over limit</Badge>}
          {isNearLimit && (
            <Badge className="bg-amber-500 text-ink-1000 hover:bg-amber-500/90">
              Near limit
            </Badge>
          )}
        </CardTitle>
        <CardDescription>
          30-day cycle: {formatDateUtc(data.cycleStart)} –{" "}
          {formatDateUtc(data.cycleEnd)} UTC
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="space-y-2">
          <div className="flex items-baseline justify-between">
            <div className="text-2xl font-semibold">
              ${data.currentSpend.toFixed(2)}
              <span className="text-muted-foreground text-base font-normal">
                {" "}/{" "}
                {isUnlimited ? "Unlimited" : `$${data.effectiveCap!.toFixed(2)}`}
              </span>
            </div>
            <div className="text-sm text-muted-foreground">
              {isUnlimited ? "No cap" : `${data.percent.toFixed(1)}%`}
            </div>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className={`h-full transition-all ${barColor}`}
              style={{ width: `${isUnlimited ? 0 : percentClamped}%` }}
            />
          </div>
          {isCliEngine(data.engine) && (
            <p className="text-xs text-muted-foreground">
              {`Audits on the ${AUDIT_ENGINE_DISPLAY_LABELS[data.engine]} use your subscription. They add tokens here, not dollars, and the 30-day cap never stops them.`}
            </p>
          )}
          {isUnlimited && (
            <p className="text-xs text-muted-foreground">
              This project has no 30-day cap. That is the default for a new
              project: you pay for the instance key, so the cap is your call.
              Set one below to stop runs on the instance key at an amount.
            </p>
          )}
          {data.override && (
            <p className="text-xs text-muted-foreground">
              Active override: +${data.override.extraUsd.toFixed(2)} — expires{" "}
              {formatDateUtc(data.override.expiresAt)} UTC
            </p>
          )}
        </div>

        {data.breakdown.length > 0 && (
          <div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Kind</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead className="text-right">Tokens</TableHead>
                  <TableHead className="text-right">Calls</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.breakdown.map((row) => (
                  <TableRow key={row.kind}>
                    <TableCell>{kindLabel(row.kind)}</TableCell>
                    <TableCell className="text-right">
                      ${row.cost.toFixed(4)}
                    </TableCell>
                    <TableCell className="text-right">
                      {row.tokens.toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right">{row.callCount}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        <Separator />

        <div className="space-y-4">
          <h3 className="text-sm font-medium">Budget settings</h3>
          <div className="space-y-2">
            <Label htmlFor="monthlyCap">30-day cap (USD)</Label>
            <div className="flex gap-2">
              <Input
                id="monthlyCap"
                type="number"
                min="0"
                step="0.01"
                placeholder="Unlimited"
                value={capInput}
                onChange={(e) => {
                  setCapInput(e.target.value);
                  capDirty.current = true;
                }}
              />
              <Button
                variant="outline"
                onClick={handleRemoveCap}
                disabled={capInput === ""}
              >
                Remove cap
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Leave empty for unlimited spending.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="alertThreshold">
              Alert threshold: {thresholdInput}%
            </Label>
            <input
              id="alertThreshold"
              type="range"
              min="0"
              max="100"
              step="1"
              value={thresholdInput}
              onChange={(e) => {
                setThresholdInput(Number(e.target.value));
                capDirty.current = true;
              }}
              className="w-full"
            />
          </div>
          <Button onClick={handleSaveCap} disabled={saving}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </div>

        {isSuperAdmin && (
          <>
            <Separator />
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-medium">Super-admin override</h3>
                <p className="text-xs text-muted-foreground">
                  Grant extra budget for the current cycle. Cumulative with any
                  active override.
                </p>
              </div>
              <Label htmlFor="extraBudget">Extra budget (USD)</Label>
              <div className="flex gap-2">
                <Input
                  id="extraBudget"
                  type="number"
                  min="0.01"
                  step="0.01"
                  placeholder="e.g. 5"
                  value={overrideInput}
                  onChange={(e) => setOverrideInput(e.target.value)}
                />
                <Button
                  variant="secondary"
                  onClick={handleGrantOverride}
                  disabled={granting || overrideInput.trim() === ""}
                >
                  {granting ? "Granting..." : "Grant"}
                </Button>
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

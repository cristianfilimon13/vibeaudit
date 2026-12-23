import { ShieldCheck } from "lucide-react";

import { Badge } from "@/components/ui/badge";

const EXPLANATION =
  "VibeAudit redacts detected secrets (API keys, env vars, connection strings) before it stores the report. It does not keep the raw values.";

export interface SecretsRedactedBadgeProps {
  count: number;
}

/**
 * Trust signal: how many findings had a secret redacted before we
 * stored the report. Renders nothing when nothing was redacted. Copy is
 * calibrated to what the patterns actually cover — "redacted", not "zero
 * secrets stored".
 */
export function SecretsRedactedBadge({ count }: SecretsRedactedBadgeProps) {
  if (count <= 0) return null;

  const label = `${count} secret${count === 1 ? "" : "s"} redacted before storage`;

  return (
    <Badge
      variant="outline"
      className="border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-300"
      title={EXPLANATION}
      data-testid="secrets-redacted-badge"
    >
      <ShieldCheck className="h-3 w-3" />
      {label}
      <span className="sr-only">. {EXPLANATION}</span>
    </Badge>
  );
}

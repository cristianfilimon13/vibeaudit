import { createHash } from "crypto";

/**
 * Stable, non-reversible identifier for an email address, safe to write to logs.
 * Lets us correlate log lines for the same recipient without persisting the raw
 * PII. 12 hex chars (48 bits) is collision-safe for log-correlation volumes.
 */
export function hashEmailForLogs(email: string): string {
  return createHash("sha256").update(email).digest("hex").slice(0, 12);
}


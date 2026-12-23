/**
 * Format cost as a USD string for UI display.
 */
export function formatCost(usd: number): string {
  if (usd < 0.01) return "< $0.01";
  if (usd < 1) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(2)}`;
}

/**
 * Format token count (e.g. 55000 -> "55K").
 */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

const tokenEstimateFormat = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumSignificantDigits: 2,
});

/**
 * Format a rough token estimate with two significant digits
 * (e.g. 77_110_000 -> "77M", 858_400 -> "860K"). An estimate is never exact,
 * so more digits only add noise. Telemetry keeps formatTokens.
 */
export function formatTokenEstimate(n: number): string {
  return tokenEstimateFormat.format(n);
}

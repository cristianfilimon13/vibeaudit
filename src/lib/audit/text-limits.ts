// Single source of truth for the length cap on LLM-derived @db.Text fields,
// imported by both the parser (completeFinding) and the size sweeps.
// A verbose model response can otherwise bloat a single row without bound; the
// cap is applied at the parse write boundary so nothing oversized ever hits the DB.
export const TEXT_FIELD_MAX_CHARS = 50_000;

// Appended to truncated values so the cap is visible to users and devs (not a
// silent cut). Counted against the cap so the result never exceeds the limit.
const TRUNCATION_SUFFIX = " [truncated]";

/**
 * Cap a text field at `max` characters, appending a visible `[truncated]` marker.
 * The returned string is guaranteed to be at most `max` characters. null and
 * undefined pass through as null (optional fields stay optional).
 */
export function capText(
  value: string | null | undefined,
  max: number = TEXT_FIELD_MAX_CHARS
): string | null {
  if (value === null || value === undefined) return null;
  if (value.length <= max) return value;

  const headLength = Math.max(0, max - TRUNCATION_SUFFIX.length);
  return value.slice(0, headLength) + TRUNCATION_SUFFIX;
}

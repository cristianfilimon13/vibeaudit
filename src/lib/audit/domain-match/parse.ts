import { z } from "zod";
import type { DomainMatchAliases, DomainMatchPair } from "./types";

export const domainMatchPairsSchema = z.array(z.strictObject({
  olderFindingId: z.string().min(1),
  newerFindingId: z.string().min(1),
  reason: z.string(),
})).refine(
  (pairs) => new Set(pairs.map(({ olderFindingId }) => olderFindingId)).size === pairs.length,
  "Each older finding may appear in only one pair.",
);

const responseSchema = z.strictObject({
  pairs: z.array(z.strictObject({ old: z.string(), new: z.string(), reason: z.string() })),
});

function extractJsonObject(content: string): string {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  const unfenced = fenced ? fenced[1].trim() : trimmed;
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  return start !== -1 && end > start ? unfenced.slice(start, end + 1) : unfenced;
}

export function parseDomainMatchResponse(
  text: string,
  aliases: DomainMatchAliases,
): { ok: true; pairs: DomainMatchPair[] } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(extractJsonObject(text));
  } catch {
    return { ok: false, error: "The match response contains invalid JSON." };
  }
  const response = responseSchema.safeParse(value);
  if (!response.success) return { ok: false, error: "The match response has an invalid pair format." };

  const pairs: DomainMatchPair[] = [];
  for (const pair of response.data.pairs) {
    if (!Object.hasOwn(aliases.older, pair.old) || !Object.hasOwn(aliases.newer, pair.new)) {
      return { ok: false, error: "The match response refers to an unknown finding alias." };
    }
    pairs.push({
      olderFindingId: aliases.older[pair.old],
      newerFindingId: aliases.newer[pair.new],
      reason: pair.reason,
    });
  }
  const parsed = domainMatchPairsSchema.safeParse(pairs);
  return parsed.success
    ? { ok: true, pairs: parsed.data }
    : { ok: false, error: "The match response repeats an older finding." };
}

export function parseStoredDomainMatchPairs(value: unknown): DomainMatchPair[] | null {
  const parsed = domainMatchPairsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

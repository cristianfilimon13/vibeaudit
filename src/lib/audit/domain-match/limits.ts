// Client-safe: the compare view reads this limit, so it can't live beside
// node:crypto in inputs.ts.
export const DOMAIN_MATCH_MAX_FINDINGS_PER_SIDE = 150;

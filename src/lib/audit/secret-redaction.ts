/**
 * Single source of truth for secret detection + masking.
 *
 * Used at the parse/write boundary in `runDomain()` so detected secrets are
 * destroyed in place before anything reaches Postgres (never persist
 * secrets in cleartext). Coverage is heuristic, NOT semantic: an allow-list of
 * known key prefixes (AWS `AKIA`/`ASIA` and Stripe `sk_live_`/`rk_live_`
 * included), env assignments whose UPPERCASE name holds a keyword, with or
 * without quotes around the value, and inline connection-string credentials.
 * Secrets outside these patterns (e.g. hardcoded passwords, a lowercase name)
 * are NOT caught — see CLAUDE.md for the calibrated sales claim.
 *
 * Masking is mixed by family (product decision):
 *  - API keys keep the provider prefix (rotation aid, the provider is public
 *    info): `sk-***REDACTED***`, `ghp_***REDACTED***`.
 *  - Env assignments + connection-string credentials are masked fully — there
 *    the leading characters are a fragment of the real secret, not metadata.
 *    The quotes around an env value stay.
 *
 * Every pattern runs on the text as written, and the masks apply in one pass
 * (`findSecretMasks` + `applyMasks`). With one pass after another, a mask
 * changes what the next pattern sees: it can grow a userinfo past its bound,
 * or cut a secret so the next pattern matches only part of it.
 */

import { capText } from "./text-limits";

export const REDACTED = "***REDACTED***";

// The prefixes of every GitHub credential: fine-grained PAT, classic PAT, OAuth
// token, App user token, App installation token and refresh token. The one
// list for every scrubber that must recognise a GitHub credential (secret
// redaction, the git error scrub, the log prefix of a credential).
export const GITHUB_TOKEN_PREFIXES = [
  "github_pat_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
] as const;

/** The GitHub prefix `value` starts with, or `null` when it has none. */
export function githubTokenPrefix(value: string): string | null {
  return GITHUB_TOKEN_PREFIXES.find((prefix) => value.startsWith(prefix)) ?? null;
}

// Known provider prefixes (with their delimiter). Kept literally on redaction so
// the provider stays identifiable (`sk-***REDACTED***`). `find` returns the first
// prefix the match starts with; the families are mutually non-prefixing
// (`github_pat_` does not start with `ghp_` and vice versa), so order is moot.
const API_KEY_PREFIXES = [
  "xkeysib-",
  "cal_live_",
  ...GITHUB_TOKEN_PREFIXES,
  "sk-",
  "sk_live_",
  "rk_live_",
  "AKIA",
  "ASIA",
] as const;

// An AWS access key id is its prefix and exactly 16 characters.
const API_KEY_PATTERN =
  /\b(xkeysib-[A-Za-z0-9_-]+|cal_live_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]+|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|[sr]k_live_[A-Za-z0-9_]+|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g;

// Every repeated group that can backtrack is bounded: up to 128 name characters
// on each side of the keyword, a scheme of 1-32 letters, a userinfo of 1-512
// characters. Unbounded, a long run of `TOKEN` or `a://` in an audited file
// backtracks quadratically and blocks the worker for tens of seconds. The
// unquoted env value, the URL host and the API-key body stay unbounded.
// Past a bound the value is not redacted (documented limit). Only a quoted
// env value crosses whitespace, and nothing crosses a line break: redaction
// keeps the line count of the text.
//
// Find names independently of their values. A bare value can run right up
// to the next opening quote and swallow the name of a quoted assignment.
const ENV_NAME_PATTERN =
  /\b[A-Z0-9_]{0,128}(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]{0,128}=/g;

// Keep a semicolon inside a bare secret unless it separates two assignments.
// A placeholder in one statement must not exempt its neighbour.
const BARE_VALUE_END = new RegExp("[\\s\"'`]|;(?=" + ENV_NAME_PATTERN.source + ")", "g");

/** The most characters a quoted env value has, as written between its quotes. */
export const MAX_QUOTED_VALUE_LEN = 512;

const CONNECTION_STRING_PATTERN = /\b([a-z]{1,32}):\/\/([^@\s]{1,512})@([^\s/]+)/gi;

const PLACEHOLDER_PATTERN = /example|changeme|your-/;
// A passphrase can contain an example word. Exempt only the complete
// placeholder spellings, never an arbitrary suffix of "your-" or "example".
const QUOTED_PLACEHOLDER_PATTERN = /^(?:example|changeme|your-|(?:example|your)-(?:api-key|key|token|password|secret|private-key))$/;

// `API_KEY="<token>"`: a quoted value that is only words between angle brackets.
const ANGLE_PLACEHOLDER_PATTERN = /^<[a-z][a-z _-]*>$/;

/** A span of the text as written, `start` inclusive and `end` exclusive. */
export interface TextMask {
  start: number;
  end: number;
  replacement: string;
}

function secretMask(start: number, length: number): TextMask {
  return { start, end: start + length, replacement: REDACTED };
}

/**
 * The index of the quote that closes the value that starts at `start`, or -1
 * when the line or the 512-character bound ends first. A quote after a
 * backslash belongs to the value, unless no other quote closes it
 * (`'C:\dir\'`). A scan ends at the next plain quote of its kind, and every
 * opening quote is one, so the scans of a text add up to linear time.
 */
function closingQuoteIndex(text: string, start: number, quote: string): number {
  const last = Math.min(text.length - 1, start + MAX_QUOTED_VALUE_LEN);
  let escapedQuote = -1;
  let boundaryQuote = -1;
  for (let i = start; i <= last; i++) {
    const char = text[i];
    if (char === quote) return i;
    if (char === "\n" || char === "\r") return escapedQuote;
    if (char !== "\\" || i === last) continue;
    // A pair: the character after the backslash cannot close the value.
    if (text[i + 1] === quote) {
      escapedQuote = i + 1;
      // A literal final backslash may precede either dotenv quote. Remember
      // a possible end before punctuation or whitespace, but prefer a
      // plain closing quote if the value continues inside the scan window.
      if (!/[\p{L}\p{N}_]/u.test(text[i + 2] ?? "")) boundaryQuote = escapedQuote;
    }
    if (text[i + 1] === quote || text[i + 1] === "\\") i++;
  }
  // A long comment can outlive the window. An escaped quote inside a
  // longer word alone is no evidence that the value ended within the limit.
  const next = text[last + 1];
  return next === undefined || next === "\n" || next === "\r" ? escapedQuote : boundaryQuote;
}

/** An env assignment: `start` is its name, `end` is past its closing quote, if any. */
interface EnvAssignment {
  start: number;
  end: number;
  valueStart: number;
  valueEnd: number;
  quoted: boolean;
}

/**
 * The env assignments of `text` whose name holds a keyword, in order. One can
 * sit inside the quotes of another.
 */
function* findEnvAssignments(text: string): Generator<EnvAssignment> {
  let bareEnd = 0;
  for (const match of text.matchAll(ENV_NAME_PATTERN)) {
    const start = match.index;
    const valueStart = start + match[0].length;
    const quote = text[valueStart];
    if (quote !== '"' && quote !== "'") {
      // TOKEN=TOKEN=... is one bare run. Rescanning its suffix for every
      // name (including the placeholder check) would be quadratic.
      if (valueStart < bareEnd) continue;
      BARE_VALUE_END.lastIndex = valueStart;
      bareEnd = BARE_VALUE_END.exec(text)?.index ?? text.length;
      if (bareEnd > valueStart) {
        yield { start, end: bareEnd, valueStart, valueEnd: bareEnd, quoted: false };
      }
      continue;
    }
    const close = closingQuoteIndex(text, valueStart + 1, quote);
    if (close > valueStart + 1) {
      yield { start, end: close + 1, valueStart: valueStart + 1, valueEnd: close, quoted: true };
    }
  }
}

/**
 * The spans of the quoted env assignments of `text`, name and quotes included,
 * sorted by start. For a caller that must cut text before redaction: a quoted
 * value can hold whitespace, so a cut on whitespace can split it.
 */
export function findQuotedAssignments(text: string): { start: number; end: number }[] {
  return [...findEnvAssignments(text)].filter((assignment) => assignment.quoted);
}

/**
 * The env value `text[start, end)` as the placeholder check reads it: every
 * span of `known` inside it reads as `***REDACTED***`. `known` is sorted and
 * has no overlap; `from` is the first span that ends after `start`. A
 * placeholder word inside an API key or a connection string
 * (`PASSWORD=prefix/sk-example/suffix`) then does not exempt the whole value.
 */
function valueForPlaceholderCheck(
  text: string,
  start: number,
  end: number,
  known: readonly TextMask[],
  from: number
): string {
  let out = "";
  let cursor = start;
  for (let i = from; i < known.length && known[i].start < end; i++) {
    out += text.slice(cursor, Math.max(cursor, known[i].start)) + REDACTED;
    cursor = Math.min(end, known[i].end);
  }
  return out + text.slice(cursor, end);
}

/**
 * Finds every known secret in `text` and returns the spans to destroy: the
 * userinfo and the host of a connection string, the body of an API key (the
 * prefix stays), the value of an env assignment without its quotes. Spans can
 * overlap; `applyMasks` merges them. Quoted values must be placeholders in
 * their entirety. Bare values keep their original placeholder-word check.
 */
export function findSecretMasks(text: string): TextMask[] {
  const masks: TextMask[] = [];

  for (const match of text.matchAll(CONNECTION_STRING_PATTERN)) {
    const [, scheme, userinfo, host] = match;
    const userinfoStart = match.index + scheme.length + "://".length;
    const hostStart = userinfoStart + userinfo.length + "@".length;
    masks.push(secretMask(userinfoStart, userinfo.length), secretMask(hostStart, host.length));
  }

  for (const match of text.matchAll(API_KEY_PATTERN)) {
    const prefix = API_KEY_PREFIXES.find((p) => match[0].startsWith(p)) ?? "";
    masks.push(secretMask(match.index + prefix.length, match[0].length - prefix.length));
  }

  // The env values come in order of their start, so one cursor walks the sorted
  // spans once. Only a quoted value can overlap another, and it is bounded:
  // linear in the text.
  const known = mergeMasks(masks);
  let from = 0;
  for (const { valueStart, valueEnd, quoted } of findEnvAssignments(text)) {
    while (from < known.length && known[from].end <= valueStart) from++;
    const checked = valueForPlaceholderCheck(text, valueStart, valueEnd, known, from).toLowerCase();
    if (quoted
      ? QUOTED_PLACEHOLDER_PATTERN.test(checked) || ANGLE_PLACEHOLDER_PATTERN.test(checked)
      : PLACEHOLDER_PATTERN.test(checked)) continue;
    masks.push(secretMask(valueStart, valueEnd - valueStart));
  }

  return masks;
}

/**
 * Sorts the spans and merges the ones that overlap into one span masked with
 * `***REDACTED***`, so every character of every span stays covered. The result
 * is in order and has no overlap. O(n log n) in the span count.
 */
export function mergeMasks(masks: readonly TextMask[]): TextMask[] {
  const sorted = [...masks].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextMask[] = [];
  for (const mask of sorted) {
    const last = merged[merged.length - 1];
    if (last && mask.start < last.end) {
      merged[merged.length - 1] = {
        start: last.start,
        end: Math.max(last.end, mask.end),
        replacement: REDACTED,
      };
    } else {
      merged.push(mask);
    }
  }
  return merged;
}

/** Replaces each span of `text` with its replacement, in one pass (see `mergeMasks`). */
export function applyMasks(text: string, masks: readonly TextMask[]): string {
  let out = "";
  let cursor = 0;
  for (const mask of mergeMasks(masks)) {
    out += text.slice(cursor, mask.start) + mask.replacement;
    cursor = mask.end;
  }
  return out + text.slice(cursor);
}

/**
 * Redacts every known secret family in `text`, destroying the raw value in
 * place. Returns the redacted string and whether at least one substitution was
 * made (used to set `Finding.redactionApplied`). A nullish input passes through
 * as `{ value: null, changed: false }`.
 */
export function redactSecrets(text: string | null | undefined): {
  value: string | null;
  changed: boolean;
} {
  if (text === null || text === undefined) return { value: null, changed: false };

  const masks = findSecretMasks(text);
  return { value: applyMasks(text, masks), changed: masks.length > 0 };
}

/**
 * Redacts, then cuts to `maxChars`. A cut at a character position must come
 * after redaction: cut first, a secret on the boundary loses the part a
 * pattern needs (the `@` of a connection string, the keyword of an env name)
 * and its other half is stored in cleartext.
 */
export function redactThenCap(text: string, maxChars: number): string {
  return (redactSecrets(text).value ?? text).slice(0, maxChars);
}

/** Finding fields use the visible truncation marker and keep a redaction flag. */
export function redactAndCapFindingBody(body: {
  description: string;
  codeSnippet: string | null;
  suggestion: string | null;
}) {
  const description = redactSecrets(body.description);
  const codeSnippet = redactSecrets(body.codeSnippet);
  const suggestion = redactSecrets(body.suggestion);
  return {
    description: capText(description.value) ?? "",
    codeSnippet: capText(codeSnippet.value),
    suggestion: capText(suggestion.value),
    redactionApplied: description.changed || codeSnippet.changed || suggestion.changed,
  };
}

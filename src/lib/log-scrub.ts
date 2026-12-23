import {
  applyMasks,
  findQuotedAssignments,
  findSecretMasks,
  MAX_QUOTED_VALUE_LEN,
  mergeMasks,
  REDACTED,
  type TextMask,
} from "@/lib/audit/secret-redaction";

// Bearer / Authorization-header tokens are common in subprocess stderr and are
// NOT covered by the at-rest `redactSecrets` allow-list. Log-time scrubbing may
// be more aggressive than the at-rest path (over-redacting a log line is
// harmless), so we mask them here on top of the shared secret families.
// Look ahead for the value so a token that is itself another Bearer label
// starts a match too, including after a label carried from a prior stderr line.
const BEARER_TOKEN_PATTERN = /\bbearer\s+(?=([A-Za-z0-9._~+/=-]+))/gi;

// An email is `/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g`, found by
// `findEmails` in linear time: run as one regex, it retries every start inside
// a long run of local-part characters, and a capped value with no `@` blocks
// the process for tens of seconds.
const LOCAL_PART_RUN_PATTERN = /[a-zA-Z0-9._%+-]+/g;
const DOMAIN_PATTERN = /[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/y;

// `sanitize()` runs the scrub on every string value of every log call, so an
// unbounded scan turns a single multi-MB log value (e.g. a dumped SDK partial
// result) into megabytes of regex work on the hot path. A value this large is
// itself abnormal, so we cap it: keep the head and drop the tail. Nothing
// unscrubbed is ever emitted — the tail is removed, not passed through (R4).
const MAX_SCRUB_LEN = 256_000;

const WHITESPACE = /\s/;

// The index of the last whitespace of `text` at or before `from`; 0 when there
// is none, which keeps an empty head.
function lastWhitespaceIndex(text: string, from: number): number {
  let index = from;
  while (index > 0 && !WHITESPACE.test(text[index])) index -= 1;
  return index;
}

// Bound an oversized value BEFORE any regex runs over it, so both the
// secret-family scan AND the email scan in sanitizeText() operate on the capped
// string rather than the raw multi-MB original.
//
// This cut runs before redaction, so it lands on the last whitespace of the
// window: a cut inside a secret would leave a fragment no pattern matches. Two
// secret patterns cross whitespace. Bearer does between the label and the
// token, and a cut there drops the token whole with the tail. A quoted env
// value can hold whitespace, and a cut there would keep its start without the
// closing quote, so the cut moves to the last whitespace before the assignment.
// A window with no whitespace keeps nothing but the marker.
function capForScrub(text: string) {
  if (text.length <= MAX_SCRUB_LEN) return { head: text, marker: "" };
  let cut = lastWhitespaceIndex(text, MAX_SCRUB_LEN - 1);
  // The closing quote of a value the cut splits can sit past the window. The
  // list is sorted by start, so in reverse order a moved cut can only land
  // inside an assignment that is still to come.
  const assignments = findQuotedAssignments(text.slice(0, MAX_SCRUB_LEN + MAX_QUOTED_VALUE_LEN));
  for (const { start, end } of assignments.reverse()) {
    if (start < cut && cut < end) cut = lastWhitespaceIndex(text, start);
  }
  // The marker would replace the separator that identifies a closing quote
  // after a literal backslash. Let the scrubbers see the end of the line.
  return { head: text.slice(0, cut), marker: `…[+${text.length - cut} chars truncated]` };
}

// The secret spans of an already capped string: the shared families plus
// Bearer tokens. Every pattern runs on the text as written (see
// `findSecretMasks`), so one mask never hides a secret from another pattern.
function findLogSecretMasks(text: string): TextMask[] {
  const masks = findSecretMasks(text);
  for (const match of text.matchAll(BEARER_TOKEN_PATTERN)) {
    const start = match.index + match[0].length;
    masks.push({ start, end: start + match[1].length, replacement: REDACTED });
  }
  return masks;
}

/**
 * Best-effort scrub of secrets from a free-text string before it reaches a log
 * transport (e.g. subprocess stderr). Reuses the at-rest `redactSecrets`
 * allow-list as the shared core — single source of truth — then adds log-only
 * heuristics (Bearer tokens) that would be too aggressive for persisted findings
 * but are safe for the log sink. Does NOT alter the at-rest guarantees.
 */
export function scrubSecretsFromText(text: string): string {
  const { head, marker } = capForScrub(text);
  return applyMasks(head, findLogSecretMasks(head)) + marker;
}

// Each email in `text` as its start, its `@` and its end, the same matches the
// one regex gives. Only the end of a local-part run can be followed by `@`, so
// each run is tried once, and the domain is read once after each `@`. A match
// starts no earlier than the end of the one before it, like a global regex.
function* findEmails(text: string): Generator<{ start: number; at: number; end: number }> {
  let previousEnd = 0;
  for (const run of text.matchAll(LOCAL_PART_RUN_PATTERN)) {
    const at = run.index + run[0].length;
    const start = Math.max(run.index, previousEnd);
    if (text[at] !== "@" || start >= at) continue;
    DOMAIN_PATTERN.lastIndex = at + 1;
    if (!DOMAIN_PATTERN.test(text)) continue;
    previousEnd = DOMAIN_PATTERN.lastIndex;
    yield { start, at, end: previousEnd };
  }
}

/**
 * The log form of a string value: capped, secrets scrubbed, and each email's
 * local part masked down to its first and last character (`f***o@bar.com`;
 * a local part of one or two characters keeps the first: `a***@b.com`).
 *
 * The email pattern runs on the same text as the secret patterns, and every
 * mask applies in one pass. A secret mask applied first hides an email from
 * the email pattern; an email mask applied first grows a connection-string
 * userinfo past its bound. An email whose local part overlaps a secret is
 * masked whole.
 */
export function sanitizeText(text: string): string {
  const { head: capped, marker } = capForScrub(text);
  const secrets = mergeMasks(findLogSecretMasks(capped));
  const masks: TextMask[] = [...secrets];
  let next = 0;
  for (const { start, at: localEnd } of findEmails(capped)) {
    // Emails come in order and never overlap, so the first secret that ends
    // after this email's start only moves forward: one pass over both lists.
    while (next < secrets.length && secrets[next].end <= start) next += 1;
    if (next < secrets.length && secrets[next].start < localEnd) {
      masks.push({ start, end: localEnd, replacement: REDACTED });
    } else {
      const keepLast = localEnd - start > 2 ? 1 : 0;
      masks.push({ start: start + 1, end: localEnd - keepLast, replacement: "***" });
    }
  }
  return applyMasks(capped, masks) + marker;
}

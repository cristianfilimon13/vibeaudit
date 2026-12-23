export const INLINE_PROMPT_TEXT_MAX_CHARS = 200;

const MIN_FENCE_LENGTH = 3;

/**
 * Text the app does not control (a finding title, a project name) as one line
 * of a prompt. Without a newline or a `#` at the start, it cannot open a
 * section of its own.
 */
export function inlinePromptText(value: string): string {
  return value
    .replace(/[\s\u0085]+/g, " ")
    .replace(/^[# ]+/, "")
    .slice(0, INLINE_PROMPT_TEXT_MAX_CHARS)
    // The cut can split a surrogate pair. Half of a pair is not valid text.
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();
}

/**
 * Multi-line text the app does not control, as a data block. The fence is
 * longer than any run of backticks in the body, so the body cannot close it.
 * `header` is app text on one line. It tells the model what the data is.
 */
export function fencedDataBlock(header: string, body: string): string {
  const longestRun = (body.match(/`+/g) ?? []).reduce(
    (longest, run) => Math.max(longest, run.length),
    0
  );
  const fence = "`".repeat(Math.max(MIN_FENCE_LENGTH, longestRun + 1));
  return [header, fence, body, fence].join("\n");
}

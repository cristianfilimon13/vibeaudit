export const REVIEWER_SNIPPET_CHAR_LIMIT = 4000;
const REVIEWER_SNIPPET_TRUNCATION_SUFFIX = "\n[... trimis trunchiat]";

// The notice can itself occur in source, even at the exact character limit.
// Keep the cut position so only text from the original can support a verdict.
export function truncateForReviewer(text: string) {
  if (text.length <= REVIEWER_SNIPPET_CHAR_LIMIT) {
    return { snippet: text, sourceLength: text.length };
  }

  const sourceLength =
    REVIEWER_SNIPPET_CHAR_LIMIT - REVIEWER_SNIPPET_TRUNCATION_SUFFIX.length;
  return {
    snippet: text.slice(0, sourceLength) + REVIEWER_SNIPPET_TRUNCATION_SUFFIX,
    sourceLength,
  };
}

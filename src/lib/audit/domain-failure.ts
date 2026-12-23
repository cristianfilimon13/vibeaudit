import { isIntegrityMessage } from "./answer-integrity";
import { notAuditedReason } from "./coverage-message";

// A successful result can quote the failure message and have no raw grade.
// A failed one can receive a refined grade from static findings alone.
// Match the placeholder written by the runner, before any grade substitution.
export function isFailedDomainResult(result: {
  grade: string | null;
  findingsCompleteAt: Date | null;
  markdownRaw: string;
  auditPrompt: { domain: string };
}): boolean {
  return result.grade === null && result.findingsCompleteAt === null &&
    result.markdownRaw.startsWith(`# ${result.auditPrompt.domain} Audit Failed\n\nError: `);
}

type FailedDomainResult = Parameters<typeof isFailedDomainResult>[0];

const REASON_MARKER = "\n\nError: ";

/**
 * The texts that `publicFailureText` writes for a failed domain, next to the
 * integrity messages. An unknown text degrades to the generic sentence, so a
 * new error message that a user should read has to be added here.
 */
const PUBLIC_REASON_FORMS = [
  /^Domain audit failed\. The details are in the server log(?: \((?:run|project) [\w-]+\))?\.$/,
  /^The CLI produced more output than the limit \(\d+(?:\.\d+)? (?:MiB|bytes)\)\.$/,
  /^Anthropic API key was rejected \(BYOK\)\.$/,
  /^Anthropic circuit breaker is open$/,
];

/**
 * The public failure text the runner stored on a failed domain, else null.
 * Older runs stored the message of the caught error in the same place. It can
 * hold a server path or a provider's answer, so only a known text comes back.
 */
export function publicFailureReason(result: FailedDomainResult): string | null {
  if (!isFailedDomainResult(result)) return null;
  // The placeholder starts the text, so its marker is the first one.
  const reason = result.markdownRaw.slice(
    result.markdownRaw.indexOf(REASON_MARKER) + REASON_MARKER.length,
  );
  const known = isIntegrityMessage(reason) || PUBLIC_REASON_FORMS.some((form) => form.test(reason));
  return known ? reason : null;
}

/** `text`, unless the domain failed: then the placeholder with a public reason. */
export function publicReportText(result: FailedDomainResult, text: string): string {
  if (!isFailedDomainResult(result)) return text;
  const reason = notAuditedReason("FAILED", publicFailureReason(result));
  return `# ${result.auditPrompt.domain} Audit Failed${REASON_MARKER}${reason}`;
}

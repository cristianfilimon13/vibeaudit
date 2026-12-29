import { CLI_MODEL_NAME } from "./cli-model";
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

const GENERIC_REASON_FORM =
  /^Domain audit failed\. The details are in the server log(?: \((?:run|project) [\w-]+\))?\.$/;

/**
 * The texts that `publicFailureText` writes for a failed domain, next to the
 * integrity messages. An unknown text degrades to the generic sentence, so a
 * new error message that a user should read has to be added here.
 */
const PUBLIC_REASON_FORMS = [
  GENERIC_REASON_FORM,
  new RegExp(
    `^Codex refused (?:the model "${CLI_MODEL_NAME.source.slice(1, -1)}"|the configured model|its default model)` +
    String.raw` on this account\. Choose a different model in Settings → Integrations\.$`
  ),
  /^The CLI produced more output than the limit \(\d+(?:\.\d+)? (?:MiB|bytes)\)\.$/,
  /^Anthropic API key was rejected \(BYOK\)\.$/,
  /^Anthropic circuit breaker is open$/,
  /^Codex refused (?:the model "[\w.:/-]+"|the configured model|its default model) on this account\. Set CODEX_CLI_MODEL to a model you can use, then restart the worker\.$/,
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

/** The reason that all these domains failed for, else null. The generic text is no reason. */
export function sharedFailureReason(results: readonly FailedDomainResult[]): string | null {
  const [reason, ...others] = new Set(results.map(publicFailureReason));
  if (!reason || others.length > 0 || GENERIC_REASON_FORM.test(reason)) return null;
  return reason;
}

/** Too few domains of the run were audited to report on it. */
export class DomainsFailedError extends Error {
  readonly publicMessage: string;

  /** `reason` is a public text, or null when only the log knows the cause. */
  constructor(failed: number, planned: number, reason: string | null, auditRunId: string) {
    super(`${failed}/${planned} domains failed`);
    this.name = "DomainsFailedError";
    this.publicMessage = `${this.message}. ${
      reason ?? `The details are in the server log (run ${auditRunId}).`
    }`;
  }
}

/** `text`, unless the domain failed: then the placeholder with a public reason. */
export function publicReportText(result: FailedDomainResult, text: string): string {
  if (!isFailedDomainResult(result)) return text;
  const reason = notAuditedReason("FAILED", publicFailureReason(result));
  return `# ${result.auditPrompt.domain} Audit Failed${REASON_MARKER}${reason}`;
}

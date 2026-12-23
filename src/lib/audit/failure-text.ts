import { githubAccessErrorMessage } from "@/lib/github/access-error-copy";
import {
  CloneMissingError,
  GithubRepoChangedError,
  MissingInstallationError,
  MissingPatError,
  ProjectCredentialError,
  RemoteBranchNotFoundError,
  SourceDisconnectedError,
} from "@/lib/github/errors";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import { log } from "@/lib/logger";
import { KeyInvalidError } from "./anthropic-key";
import { AuditCanceledError } from "./cancellation";
import { CircuitOpenError } from "./circuit-breaker";
import { CodeReviewGraphMissingError, describeGraphError } from "./graph/wrapper-contract";
import { redactThenCap } from "./secret-redaction";

export const FAILURE_TEXT_MAX_CHARS = 1_000;

const PHASE_LABEL = {
  launch: "Audit launch",
  clone: "Repository clone",
  graph_index: "Graph indexing",
  prompt_generation: "Prompt generation",
  audit: "Audit",
  domain: "Domain audit",
  static_analysis: "Static analysis",
  checklist: "Checklist",
  refinement: "Quality review",
  recheck: "Re-check",
  match: "Finding match",
  dead_letter: "Background job",
} as const;

export type FailurePhase = keyof typeof PHASE_LABEL;

export interface FailureTextContext {
  phase: FailurePhase;
  runId?: string | null;
  projectId?: string | null;
}

declare const publicFailureBrand: unique symbol;
export type PublicFailureText = string & { readonly [publicFailureBrand]: true };

function knownMessage(error: unknown): string | null {
  if (
    typeof error === "object" &&
    error !== null &&
    "publicMessage" in error &&
    typeof error.publicMessage === "string"
  ) {
    return error.publicMessage;
  }
  if (error instanceof SourceDisconnectedError) return githubAccessErrorMessage(error.reason);
  if (error instanceof GithubRepoChangedError) return githubAccessErrorMessage(error.code);
  // asGithubUnavailable can forward a provider diagnostic as the message.
  if (error instanceof GithubUnavailableError) return "GitHub is unavailable";

  // These classes already use their message as public copy. An indexer's
  // process error and a path refusal can name files on the server.
  if (
    error instanceof MissingPatError ||
    error instanceof MissingInstallationError ||
    error instanceof ProjectCredentialError ||
    error instanceof CloneMissingError ||
    error instanceof RemoteBranchNotFoundError ||
    error instanceof CircuitOpenError ||
    error instanceof KeyInvalidError ||
    error instanceof AuditCanceledError ||
    error instanceof CodeReviewGraphMissingError
  ) {
    return error.message;
  }
  return null;
}

function maskAndCap(text: string): PublicFailureText {
  return redactThenCap(text, FAILURE_TEXT_MAX_CHARS) as PublicFailureText;
}

/** Only for app-written notes. A caught error must go through publicFailureText. */
export function publicFailureNote(text: string): PublicFailureText {
  return maskAndCap(text);
}

/** The project owner reads persisted failure text on screen and in email. */
export function publicFailureText(error: unknown, ctx: FailureTextContext): PublicFailureText {
  const { phase, runId, projectId } = ctx;
  const detail =
    !(error instanceof Error) &&
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
      ? error.message
      : describeGraphError(error);
  log.error("failure_text_detail", { phase, runId, projectId, error: detail });

  const reference = runId ? ` (run ${runId})` : projectId ? ` (project ${projectId})` : "";
  return maskAndCap(
    knownMessage(error) ?? `${PHASE_LABEL[phase]} failed. The details are in the server log${reference}.`
  );
}

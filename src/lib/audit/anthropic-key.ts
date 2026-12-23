import Anthropic from "@anthropic-ai/sdk";
import { prisma } from "@/lib/prisma";
import { decryptAnthropicKey } from "@/lib/crypto/anthropic-key-encryption";
import { getAuditModel } from "@/lib/audit/models";
import type { SdkLoopResult } from "@/lib/audit/sdk-loop";

export type ClaudeKeySource = "managed" | "byok";

export interface ClaudeKeyConfig {
  source: ClaudeKeySource;
  apiKey?: string;
}

/**
 * The single source of truth for external-call (Anthropic SDK) error
 * classification. Everything downstream — retry gating, the circuit breaker,
 * `normalizeAnthropicKeyError`, and the `KeyInvalid` signal — consumes this
 * instead of re-deriving status from strings. CLI engines never hit the SDK and
 * are classified at the process layer, not here.
 */
export type AnthropicErrorKind =
  | "auth"
  | "rate_limit"
  | "overloaded"
  | "server_error"
  | "network"
  | "timeout"
  | "bad_request"
  | "unknown";

export interface AnthropicErrorClassification {
  kind: AnthropicErrorKind;
  retryable: boolean;
  status?: number;
}

/**
 * Classify an Anthropic SDK error by `instanceof` against the SDK's typed error
 * classes. Order matters: `APIConnectionTimeoutError` extends
 * `APIConnectionError`, and both (plus the status-specific subclasses) extend
 * `APIError` — so the most specific classes must be checked first.
 */
export function classifyAnthropicError(
  err: unknown
): AnthropicErrorClassification {
  if (err instanceof Anthropic.AuthenticationError) {
    return { kind: "auth", retryable: false, status: err.status };
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return { kind: "auth", retryable: false, status: err.status };
  }
  if (err instanceof Anthropic.RateLimitError) {
    return { kind: "rate_limit", retryable: true, status: err.status };
  }
  if (err instanceof Anthropic.BadRequestError) {
    return { kind: "bad_request", retryable: false, status: err.status };
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return { kind: "timeout", retryable: true, status: err.status };
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return { kind: "network", retryable: true, status: err.status };
  }
  if (err instanceof Anthropic.APIError) {
    if (err.status === 529) {
      return { kind: "overloaded", retryable: true, status: err.status };
    }
    // Any other 5xx (incl. 500 InternalServerError, 502/503/504) is a transient
    // server-side failure — retryable. The pre-consolidation inline retry logic
    // in sdk-loop retried on status 500; routing retries through this classifier
    // must keep that, not silently narrow it (R3).
    if (typeof err.status === "number" && err.status >= 500) {
      return { kind: "server_error", retryable: true, status: err.status };
    }
    return { kind: "unknown", retryable: false, status: err.status };
  }
  return { kind: "unknown", retryable: false };
}

/**
 * Thrown by API-path callers when `classifyAnthropicError` returns
 * `kind === "auth"` on a BYOK call. The runner uses this to flip
 * `User.anthropicApiKeyStatus = "invalid"` and FAIL the run (no managed
 * fallback). Managed-key auth failures are a platform misconfiguration, not a
 * `KeyInvalid` signal, and surface as a normal error instead.
 *
 * A tool loop can lose the key after it has paid for some turns. The error then
 * carries that usage in `partialResult`, so the ledger still records it.
 */
export class KeyInvalidError extends Error {
  readonly keySource = "byok" as const;
  readonly status: number;
  readonly partialResult: SdkLoopResult | null;

  constructor(
    status: number,
    message?: string,
    options?: { partialResult?: SdkLoopResult | null }
  ) {
    super(message ?? "Anthropic API key was rejected (BYOK).");
    this.name = "KeyInvalidError";
    this.status = status;
    this.partialResult = options?.partialResult ?? null;
  }
}

export function normalizeAnthropicKeyError(error: unknown): string {
  const { kind, status } = classifyAnthropicError(error);

  if (kind === "auth") {
    return "Your Anthropic API key was rejected. Update it in Settings → Integrations before running BYOK again.";
  }
  if (kind === "rate_limit") {
    return "Your Anthropic API key hit an Anthropic rate limit. Wait a bit or increase your Anthropic limit.";
  }
  // The SDK has no dedicated class for a 402 / out-of-quota response, so it
  // arrives as a generic APIError ("unknown" kind). Keep the quota copy keyed
  // on the status code / message for that case.
  const message = (error as { message?: string })?.message ?? "";
  if (status === 402 || /quota|credit|balance/i.test(message)) {
    return "Your Anthropic account has no available quota. Add credit or update the key before running BYOK again.";
  }
  return "Anthropic key verification failed.";
}

export async function verifyAnthropicApiKey(apiKey: string): Promise<void> {
  const client = new Anthropic({ apiKey });
  try {
    await client.messages.create({
      model: getAuditModel(),
      max_tokens: 1,
      system: "Reply with OK.",
      messages: [{ role: "user", content: "OK" }],
    });
  } catch (error) {
    throw new Error(normalizeAnthropicKeyError(error));
  }
}

export async function resolveClaudeKeyForProject(project: {
  id: string;
  userId: string;
  useByok: boolean;
}): Promise<ClaudeKeyConfig> {
  if (!project.useByok) return { source: "managed" };

  const user = await prisma.user.findUnique({
    where: { id: project.userId },
    select: { anthropicApiKeyEncrypted: true, anthropicApiKeyStatus: true },
  });

  if (!user?.anthropicApiKeyEncrypted) {
    throw new Error("BYOK is enabled, but no Anthropic API key is configured.");
  }
  if (user.anthropicApiKeyStatus === "invalid") {
    throw new Error(
      "BYOK is enabled, but your Anthropic API key is marked invalid. Test or replace it in Settings → Integrations."
    );
  }

  return {
    source: "byok",
    apiKey: decryptAnthropicKey(user.anthropicApiKeyEncrypted),
  };
}

/**
 * Run-authoritative payer resolution. `AuditRun.keySource` is
 * immutable run metadata — the payer a run was launched under. Post-audit phases
 * (refinement, reconcile, rescan) and the runner itself MUST derive the key from
 * here, NOT from the mutable `project.useByok` (which the user can toggle after a
 * run starts).
 *
 * - `keySource === "managed"` → managed key (no user lookup).
 * - `keySource === "byok"` → the user's CURRENT key; missing/invalid → throw.
 *   NEVER falls back to managed — that would silently move the client's cost onto
 *   the platform, the exact invariant this guards.
 * - `keySource == null` (legacy run created before the field) → derive from the
 *   project. The caller that owns persistence (runner) back-fills it once.
 */
export async function resolveClaudeKeyForRun(run: {
  keySource: string | null;
  project: { id: string; userId: string; useByok: boolean };
}): Promise<ClaudeKeyConfig> {
  if (run.keySource == null) return resolveClaudeKeyForProject(run.project);
  if (run.keySource === "managed") return { source: "managed" };

  const user = await prisma.user.findUnique({
    where: { id: run.project.userId },
    select: { anthropicApiKeyEncrypted: true, anthropicApiKeyStatus: true },
  });

  if (!user?.anthropicApiKeyEncrypted) {
    throw new Error(
      "This run was started as BYOK, but no Anthropic API key is configured."
    );
  }
  if (user.anthropicApiKeyStatus === "invalid") {
    throw new Error(
      "This run was started as BYOK, but your Anthropic API key is marked invalid. Test or replace it in Settings → Integrations."
    );
  }

  return {
    source: "byok",
    apiKey: decryptAnthropicKey(user.anthropicApiKeyEncrypted),
  };
}

export async function hasAnthropicApiKey(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { anthropicApiKeyEncrypted: true },
  });
  return !!user?.anthropicApiKeyEncrypted;
}

/**
 * BYOK launch pre-flight. Single query that distinguishes a
 * *missing* key from a *present-but-invalid* one, so a run-trigger gate can
 * reject the second case up front (a 401/403 mid-run flips the status to
 * "invalid") instead of letting the run reach the first LLM call
 * and waste setup. Callers map `missing` → 400 (add a key) and `invalid` → 403
 * (test or replace the key). `hasAnthropicApiKey` alone (presence only) must
 * never be the sole BYOK gate on a run-trigger path.
 */
export type ByokKeyPreflight =
  | { ok: true }
  | { ok: false; reason: "missing" | "invalid" };

export async function checkByokKeyPreflight(
  userId: string
): Promise<ByokKeyPreflight> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { anthropicApiKeyEncrypted: true, anthropicApiKeyStatus: true },
  });
  if (!user?.anthropicApiKeyEncrypted) return { ok: false, reason: "missing" };
  if (user.anthropicApiKeyStatus === "invalid") {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true };
}

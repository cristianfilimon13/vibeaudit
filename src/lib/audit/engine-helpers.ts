// Engine value set + predicates live here (not backend.ts) on purpose: backend.ts
// is widely mocked in tests, and a full `vi.mock` of it drops these. Keeping the
// source of truth in an un-mocked module lets tests mock backend's I/O
// (resolveAuditBackend) while AUDIT_ENGINES, AuditEngine, and the predicates stay
// real. backend.ts re-exports AUDIT_ENGINES + AuditEngine for backward compat.

/**
 * Single source of truth for the engine value set. `AuditEngine` is derived from
 * it so the union can never drift from the runtime array. The labels match the
 * Prisma `AuditEngine` enum verbatim.
 */
export const AUDIT_ENGINES = [
  "claude_sdk",
  "claude_api",
  "claude_cli",
  "codex_cli",
  "openrouter",
] as const;

export type AuditEngine = (typeof AUDIT_ENGINES)[number];

/**
 * Engines that bill against an Anthropic API key (managed platform key or BYOK).
 * Type predicate so callers narrow `engine` to the Anthropic variants.
 */
export function isAnthropicKeyEngine(
  engine: AuditEngine | null | undefined
): engine is "claude_api" | "claude_sdk" {
  return engine === "claude_api" || engine === "claude_sdk";
}

export function isOpenRouterEngine(
  engine: AuditEngine | null | undefined
): engine is "openrouter" {
  return engine === "openrouter";
}

/**
 * Engines that run on the user's local CLI subscription (no Anthropic credits).
 */
export function isCliEngine(
  engine: AuditEngine | null | undefined
): engine is "claude_cli" | "codex_cli" {
  return engine === "claude_cli" || engine === "codex_cli";
}

/** A CLI setting is a fallback for old reports. An explicit OpenRouter pick overrides the report. */
export function modelForDomain(
  engine: AuditEngine,
  requested: string | null | undefined,
  run: { engine: AuditEngine | null; engineModel: string | null },
): string | null {
  const stored = run.engine === engine ? run.engineModel : null;
  if (isCliEngine(engine)) return stored ?? requested ?? null;
  if (isOpenRouterEngine(engine)) return requested ?? stored ?? null;
  return null;
}

export function isPlatformBilledEngine(
  engine: AuditEngine | null | undefined
): engine is "claude_api" | "claude_sdk" | "openrouter" {
  return isAnthropicKeyEngine(engine) || isOpenRouterEngine(engine);
}

/**
 * How many prompt-gen LLM calls may run at once for a given
 * engine. CLI engines (`claude_cli`/`codex_cli`) share one subscription session
 * and MUST stay strictly serial → 1. API/SDK engines parallelize up to the env
 * bound (`PROMPT_GEN_CONCURRENCY`, default 3) to cut the ~16-call critical path.
 */
export function resolvePromptGenConcurrency(
  engine: AuditEngine | null | undefined,
  maxConcurrency: number
): number {
  if (isCliEngine(engine)) return 1;
  return Math.max(1, maxConcurrency);
}

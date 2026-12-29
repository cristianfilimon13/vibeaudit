import { cliModelLabel } from "./cli-model";
import { isCliEngine } from "./engine-helpers";
import { getOpenRouterModel } from "@/lib/audit/openrouter-models";

/**
 * Single source of truth for the USER-FACING display label of each audit engine.
 * Used by the admin engine selector and run-history/detail surfaces so the same
 * engine never shows two different names.
 *
 * NOTE: `claude_sdk` is our custom tool-use loop over the Messages API, NOT the
 * official Anthropic Agent SDK — it is labelled "Legacy Messages Tool Loop" to
 * avoid that confusion. The enum *value* `claude_sdk` is persisted in the DB and
 * must never change; only this display string may.
 */
export type AuditEngineKey =
  | "claude_sdk"
  | "claude_api"
  | "claude_cli"
  | "codex_cli"
  | "openrouter";

export const AUDIT_ENGINE_DISPLAY_LABELS: Record<AuditEngineKey, string> = {
  claude_sdk: "Legacy Messages Tool Loop",
  claude_api: "Claude API",
  claude_cli: "Claude CLI",
  codex_cli: "Codex CLI",
  openrouter: "OpenRouter",
};

export function formatAuditEngineLabel(
  engine: string | null,
  engineModel?: string | null
): string {
  if (!engine) return "";

  const baseLabel =
    AUDIT_ENGINE_DISPLAY_LABELS[engine as AuditEngineKey] ?? engine;
  if (isCliEngine(engine as AuditEngineKey) && engineModel) {
    return `${baseLabel} · ${cliModelLabel(engineModel)}`;
  }
  if (engine !== "openrouter" || !engineModel) {
    return baseLabel;
  }

  return `${baseLabel} · ${getOpenRouterModel(engineModel)?.label ?? engineModel}`;
}

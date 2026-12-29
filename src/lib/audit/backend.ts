import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { AUDIT_ENGINE_DISPLAY_LABELS } from "@/lib/audit/engine-labels";
import {
  isAnthropicKeyEngine,
  isOpenRouterEngine,
  AUDIT_ENGINES,
  type AuditEngine,
} from "@/lib/audit/engine-helpers";

// `AUDIT_ENGINES` + `AuditEngine` live in engine-helpers.ts (an un-mocked module)
// so tests that `vi.mock` this widely-mocked backend module don't lose them.
// Re-exported here for backward compatibility with existing import sites.
export { AUDIT_ENGINES, type AuditEngine };

// Where the Anthropic credential for a run came from. Union-only (no DB enum)
// because the set is tiny and settled. An enum adds no integrity worth a migration.
export type KeySource = "managed" | "byok";

export const AUDIT_ENGINE_SETTING_KEY = "audit.engine";

// Display labels for audit engines. Aliased to the single source of truth in
// engine-labels.ts — the enum *values* (keys) are persisted in the DB
// and must not change; only the display strings live there.
export const AUDIT_ENGINE_LABELS: Record<AuditEngine, string> = AUDIT_ENGINE_DISPLAY_LABELS;

export interface AuditBackendResolution {
  engine: AuditEngine;
  backend: AuditEngine;
  source: "database" | "environment" | "auto";
}

export interface AuditBackendStatus extends AuditBackendResolution {
  available: boolean;
  error: string | null;
}

export function normalizeAuditEngine(value: unknown): AuditEngine | null {
  if (value === "claude_sdk" || value === "sdk") return "claude_sdk";
  if (value === "claude_api" || value === "api") return "claude_api";
  if (value === "claude_cli" || value === "cli") return "claude_cli";
  if (value === "codex_cli") return "codex_cli";
  if (value === "openrouter") return "openrouter";
  if (
    value &&
    typeof value === "object" &&
    ("engine" in value || "backend" in value)
  ) {
    return normalizeAuditEngine(
      (value as { engine?: unknown; backend?: unknown }).engine ??
        (value as { backend?: unknown }).backend
    );
  }
  return null;
}

export function resolveBackendFromEnv(): AuditBackendResolution {
  // Read process.env directly (not validateEnv()): the backend resolver is
  // exercised with process.env mutated per-test, and validateEnv() caches its
  // first result. AUDIT_USE_CLI is declared + validated in env.ts.
  if (process.env.AUDIT_USE_CLI === "true") {
    return { engine: "claude_cli", backend: "claude_cli", source: "environment" };
  }
  if (process.env.AUDIT_USE_CLI === "false") {
    return { engine: "claude_sdk", backend: "claude_sdk", source: "environment" };
  }
  // Auto-detect: prefer CLI. SDK is opt-in (either via AUDIT_USE_CLI=false,
  // a persisted app_settings row, or the per-request `engine` field). Previous
  // behavior auto-picked SDK whenever ANTHROPIC_API_KEY was set, which surprise-
  // billed devs who had a key in .env but expected CLI for local work.
  return { engine: "claude_cli", backend: "claude_cli", source: "auto" };
}

export function engineUnavailableReason(
  engine: AuditEngine,
  options?: { allowMissingApiKey?: boolean }
): string | null {
  if (
    isAnthropicKeyEngine(engine) &&
    !process.env.ANTHROPIC_API_KEY &&
    !options?.allowMissingApiKey
  ) {
    return "Claude API/SDK engine selected but ANTHROPIC_API_KEY is missing.";
  }
  // allowMissingApiKey covers only the Anthropic key: a BYOK project brings its
  // own Anthropic key, never an OpenRouter one, so OpenRouter always needs the
  // platform key.
  if (isOpenRouterEngine(engine) && !process.env.OPENROUTER_API_KEY) {
    return "OpenRouter engine selected but OPENROUTER_API_KEY is missing.";
  }
  return null;
}

export async function getPersistedAuditBackend(): Promise<AuditEngine | null> {
  const setting = await prisma.appSetting.findUnique({
    where: { key: AUDIT_ENGINE_SETTING_KEY },
    select: { value: true },
  });
  const engine = normalizeAuditEngine(setting?.value);
  if (setting && !engine) log.warn("[AuditBackend] Invalid stored engine, using fallback");
  return engine;
}

export async function setPersistedAuditBackend(
  backend: AuditEngine
): Promise<void> {
  await prisma.appSetting.upsert({
    where: { key: AUDIT_ENGINE_SETTING_KEY },
    update: { value: backend },
    create: { key: AUDIT_ENGINE_SETTING_KEY, value: backend },
  });
}

export async function resolveAuditBackend(
  preferredEngine?: string | null,
  options?: { allowMissingApiKey?: boolean }
): Promise<AuditBackendResolution> {
  const normalizedPreferred = normalizeAuditEngine(preferredEngine);
  if (normalizedPreferred) {
    const resolution = {
      engine: normalizedPreferred,
      backend: normalizedPreferred,
      source: "database" as const,
    };
    const validationError = engineUnavailableReason(resolution.engine, options);
    if (validationError) throw new Error(validationError);
    return resolution;
  }

  let resolution = resolveBackendFromEnv();

  try {
    const persisted = await getPersistedAuditBackend();
    if (persisted) {
      resolution = { engine: persisted, backend: persisted, source: "database" };
    }
  } catch (error) {
    log.warn("[AuditBackend] Failed to read persisted backend setting", {
      error: error instanceof Error ? error.message : String(error),
      fallback: resolution.engine,
      source: resolution.source,
    });
  }

  const validationError = engineUnavailableReason(resolution.engine, options);
  if (validationError) throw new Error(validationError);

  return resolution;
}

export async function getAuditBackendStatus(): Promise<AuditBackendStatus> {
  let resolution: AuditBackendResolution;

  try {
    resolution = await resolveAuditBackend();
  } catch (error) {
    try {
      const persisted = await getPersistedAuditBackend();
      resolution = persisted
        ? { engine: persisted, backend: persisted, source: "database" }
        : resolveBackendFromEnv();
    } catch {
      resolution = resolveBackendFromEnv();
    }

    return {
      ...resolution,
      available: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return { ...resolution, available: true, error: null };
}

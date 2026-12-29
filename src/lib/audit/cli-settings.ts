import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { CLI_MODEL_NAME, cliFallback, type CliEngine } from "./cli-model";
import { isCliEngine, type AuditEngine } from "./engine-helpers";

export const CLI_MODEL_KEYS = {
  claude_cli: "audit.claude_cli.model",
  codex_cli: "audit.codex_cli.model",
} as const;

export async function getCliModelSetting(engine: CliEngine) {
  const fallback = cliFallback(engine, validateEnv());
  const key = CLI_MODEL_KEYS[engine];
  try {
    const row = await prisma.appSetting.findUnique({ where: { key }, select: { value: true } });
    if (row) {
      if (typeof row.value === "string" && CLI_MODEL_NAME.test(row.value)) {
        return { model: row.value, source: "database" as const, fallback: fallback.model };
      }
      log.warn("[AuditBackend] Invalid stored CLI model, using fallback", { key });
    }
  } catch {
    log.warn("[AuditBackend] Cannot read CLI model, using fallback", { key });
  }
  return { ...fallback, fallback: fallback.model };
}

/** Use a run snapshot when present. Old runs and standalone calls read Settings. */
export async function resolveCliModel(engine: CliEngine, model?: string | null) {
  return model ?? (await getCliModelSetting(engine)).model;
}

export async function resolveRunModel(engine: AuditEngine, model?: string | null) {
  if (isCliEngine(engine)) return resolveCliModel(engine, model);
  return engine === "openrouter" ? model ?? null : null;
}

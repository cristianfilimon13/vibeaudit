import { prisma } from "@/lib/prisma";
import {
  AUDIT_ENGINE_SETTING_KEY,
  engineUnavailableReason,
  getAuditBackendStatus,
  resolveBackendFromEnv,
  setPersistedAuditBackend,
} from "./backend";
import { CLI_MODEL_KEYS, getCliModelSetting } from "./cli-settings";
import { AUDIT_ENGINES, type AuditEngine } from "./engine-helpers";

/** Only the super-admin receives this setup. No API key values cross the boundary. */
export async function getEngineSettings() {
  const [status, claude_cli, codex_cli] = await Promise.all([
    getAuditBackendStatus(),
    getCliModelSetting("claude_cli"),
    getCliModelSetting("codex_cli"),
  ]);
  return {
    ...status,
    fallback: resolveBackendFromEnv().engine,
    unavailable: Object.fromEntries(AUDIT_ENGINES.map(engine => [engine, engineUnavailableReason(engine)])),
    models: { claude_cli, codex_cli },
  };
}

export type EngineSettings = Awaited<ReturnType<typeof getEngineSettings>>;

export async function saveEngineSettings(
  engine: AuditEngine | null | undefined,
  claudeModel?: string,
  codexModel?: string
) {
  // Preserve the original engine-only endpoint and leave omitted fields alone.
  if (engine && claudeModel === undefined && codexModel === undefined) {
    return setPersistedAuditBackend(engine);
  }
  const fields = [
    [AUDIT_ENGINE_SETTING_KEY, engine],
    [CLI_MODEL_KEYS.claude_cli, claudeModel],
    [CLI_MODEL_KEYS.codex_cli, codexModel],
  ] as const;
  await prisma.$transaction(async tx => {
    for (const [key, value] of fields) {
      if (value === undefined) continue;
      if (value) {
        await tx.appSetting.upsert({ where: { key }, update: { value }, create: { key, value } });
      } else {
        await tx.appSetting.deleteMany({ where: { key } });
      }
    }
  });
}

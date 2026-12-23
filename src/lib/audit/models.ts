import { validateEnv } from "@/lib/env";

export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-4-6";

export function getAuditModel(): string {
  return validateEnv().AUDIT_MODEL;
}

export function getQualityModel(): string {
  return validateEnv().AUDIT_QUALITY_MODEL;
}

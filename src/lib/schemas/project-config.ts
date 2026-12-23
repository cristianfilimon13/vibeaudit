import { z } from "zod";
import { AuditDomain } from "@/generated/prisma";

/**
 * Detected audit phases as stored under `Project.config.auditPhases`. Mirrors
 * `DetectedPhases` in src/lib/audit/phase-detector.ts — a list of phases, each a
 * list of domains, plus the detection timestamp.
 */
export const detectedPhasesSchema = z.object({
  phases: z.array(z.array(z.nativeEnum(AuditDomain))),
  detectedAt: z.string(),
});

/**
 * Typed shape of `Project.config` (a free-form Prisma `Json?` column). Only the
 * keys we actually read are validated; `.passthrough()` preserves any others so a
 * round-trip never drops data. Add known keys here as they are discovered.
 */
export const projectConfigSchema = z
  .object({
    auditPhases: detectedPhasesSchema.optional(),
  })
  .passthrough();

export type ProjectConfig = z.infer<typeof projectConfigSchema>;

/**
 * Parse `Project.config` into a typed {@link ProjectConfig}. Never throws — on
 * null / malformed JSON it returns an empty config so callers fall back to
 * defaults (e.g. DEFAULT_AUDIT_PHASES) instead of crashing the audit path.
 */
export function parseProjectConfig(config: unknown): ProjectConfig {
  const result = projectConfigSchema.safeParse(config);
  return result.success ? result.data : {};
}

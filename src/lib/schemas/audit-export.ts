import { z } from "zod";
import { AuditDomain, FindingSeverity } from "@/generated/prisma";
import { severityOrder } from "@/lib/findings/grade";

// z.nativeEnum reads the AuditDomain enum itself, so the schema cannot drift
// from it.
export const auditExportDomainSchema = z.nativeEnum(AuditDomain);

// `?severity=CRITICAL,HIGH`: the severities a filtered export lists. The output
// is in severity order, without duplicates.
export const auditExportSeveritySchema = z
  .string()
  .transform((raw) => raw.split(","))
  .pipe(z.array(z.nativeEnum(FindingSeverity)).min(1))
  .transform((list) => severityOrder.filter((severity) => list.includes(severity)));

export const auditExportQuerySchema = z.object({
  domain: auditExportDomainSchema.optional(),
  severity: auditExportSeveritySchema.optional(),
});

export type AuditExportQuery = z.infer<typeof auditExportQuerySchema>;

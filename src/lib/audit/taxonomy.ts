import { AuditDomain } from "@/generated/prisma";

// Single source of truth for the audit domain taxonomy. Pure static
// data — no Prisma *client* import, no DB query. `active-domains.ts` is the
// only module allowed to ask the DB "which domains are active today";
// everything else (parser, sanitizer, UI) derives its taxonomy facts from
// this file.

// The allowed `**Category:**` values for a prompt's domain: the domain itself.
// The parser, the prompt sanitizer and the checklist item filter all read the
// allow-list from here, so they cannot drift apart.
export function allowedCategoriesFor(domain: AuditDomain): readonly AuditDomain[] {
  return [domain];
}

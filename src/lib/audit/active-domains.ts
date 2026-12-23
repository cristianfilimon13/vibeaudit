import type { AuditDomain } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { DOMAIN_ORDER } from "@/lib/domain-labels";

// The only module allowed to ask the DB "which audit domains are
// active today". Everything else that needs the active set (phase detection,
// estimate/scoring call sites) goes through here, so there is a single choke
// point to keep in sync with `audit_prompts.active`.

// Generous headroom over the 16 enum values so a future domain addition
// can't silently truncate the result (every findMany sets `take`).
const ACTIVE_DOMAINS_QUERY_TAKE = 50;

/** Active AuditPrompt domains, sorted by DOMAIN_ORDER (display order). */
export async function getActiveDomains(): Promise<AuditDomain[]> {
  const prompts = await prisma.auditPrompt.findMany({
    where: { active: true },
    select: { domain: true },
    take: ACTIVE_DOMAINS_QUERY_TAKE,
  });

  const activeSet = new Set<string>(prompts.map((prompt) => prompt.domain));
  return DOMAIN_ORDER.filter((domain) => activeSet.has(domain)) as AuditDomain[];
}

export async function getActiveDomainCount(): Promise<number> {
  return prisma.auditPrompt.count({ where: { active: true } });
}

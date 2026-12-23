import type { AuditDomain, PrismaClient } from "@/generated/prisma";

export interface PromptSeed {
  domain: AuditDomain;
  name: string;
  content: string;
  active: boolean;
}

/**
 * `refresh` (dev, `npm run db:seed`): an existing row takes the seed's name and
 * content. `keep-existing` (the self-hosted `migrate` service, on every start):
 * an existing row is left as it is, so an admin's edit survives a restart.
 */
export type PromptSeedMode = "refresh" | "keep-existing";

export type PromptSeedResult = "created" | "updated" | "kept";

/** The seed's mode from its command line: `--keep-existing-prompts`, exactly, keeps. */
export function promptSeedModeFromArgv(argv: readonly string[]): PromptSeedMode {
  return argv.includes("--keep-existing-prompts") ? "keep-existing" : "refresh";
}

const SEED_VERSION = 1;

// Neither mode touches `active` on an existing row, so a re-seed never turns a
// prompt back on after it was switched off on purpose. `create.active` comes
// from the entry.
export async function seedPrompt(
  client: PrismaClient,
  prompt: PromptSeed,
  mode: PromptSeedMode
): Promise<PromptSeedResult> {
  const create = {
    domain: prompt.domain,
    version: SEED_VERSION,
    name: prompt.name,
    content: prompt.content,
    active: prompt.active,
  };
  if (mode === "keep-existing") {
    // One statement, so two `migrate` starts at once cannot both insert.
    const { count } = await client.auditPrompt.createMany({ data: [create], skipDuplicates: true });
    return count === 1 ? "created" : "kept";
  }

  const where = { domain_version: { domain: prompt.domain, version: SEED_VERSION } };
  const existing = await client.auditPrompt.findUnique({ where, select: { id: true } });
  await client.auditPrompt.upsert({
    where,
    update: { name: prompt.name, content: prompt.content },
    create,
  });
  return existing ? "updated" : "created";
}

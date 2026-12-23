/**
 * The self-hosted `migrate` service seeds on every start. In that
 * mode (`keep-existing`) an existing prompt keeps an admin's edit; the dev
 * seed (`refresh`) still takes the seed's text.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AuditDomain } from "@/generated/prisma";
import { seedPrompt, type PromptSeed } from "@/lib/audit/seed-prompts";

import { dbClient } from "./setup";

const SEED: PromptSeed = {
  domain: AuditDomain.SECURITY,
  name: "Security Audit",
  content: "seeded content",
  active: true,
};

const WHERE = { domain_version: { domain: SEED.domain, version: 1 } };

async function removeRow() {
  await dbClient.auditPrompt.deleteMany({ where: { domain: SEED.domain, version: 1 } });
}

async function adminEdit() {
  await dbClient.auditPrompt.update({
    where: WHERE,
    data: { name: "Edited name", content: "edited content", active: false },
  });
}

beforeEach(removeRow);
afterEach(removeRow);

describe("seedPrompt", () => {
  it("creates a missing prompt in both modes", async () => {
    await expect(seedPrompt(dbClient, SEED, "keep-existing")).resolves.toBe("created");
    await removeRow();
    await expect(seedPrompt(dbClient, SEED, "refresh")).resolves.toBe("created");

    const row = await dbClient.auditPrompt.findUniqueOrThrow({ where: WHERE });
    expect(row).toMatchObject({ name: SEED.name, content: SEED.content, active: true });
  });

  it("keep-existing leaves an edited prompt as the admin left it", async () => {
    await seedPrompt(dbClient, SEED, "keep-existing");
    await adminEdit();

    await expect(seedPrompt(dbClient, SEED, "keep-existing")).resolves.toBe("kept");

    const row = await dbClient.auditPrompt.findUniqueOrThrow({ where: WHERE });
    expect(row).toMatchObject({ name: "Edited name", content: "edited content", active: false });
  });

  it("refresh takes the seed's name and content, and keeps `active`", async () => {
    await seedPrompt(dbClient, SEED, "refresh");
    await adminEdit();

    await expect(seedPrompt(dbClient, SEED, "refresh")).resolves.toBe("updated");

    const row = await dbClient.auditPrompt.findUniqueOrThrow({ where: WHERE });
    expect(row).toMatchObject({ name: SEED.name, content: SEED.content, active: false });
  });
});

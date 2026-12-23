import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_AUDIT_DOMAIN_COUNT } from "@/lib/usage/enforce";

// `prisma/seed.ts` instantiates a PrismaClient and runs `main()` at module load,
// so importing it would trigger real seeding. Instead we parse the seed source and
// count the active prompts it installs — a pure, DB-free invariant check that locks
// DEFAULT_AUDIT_DOMAIN_COUNT to the seeded domain count. If a domain is added or
// removed from the seed, this fails in CI until the constant is consciously updated.
function countSeededActivePrompts(): number {
  const seedPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../prisma/seed.ts"
  );
  const source = readFileSync(seedPath, "utf8");

  const arrayStart = source.indexOf("const AUDIT_PROMPTS = [");
  expect(arrayStart, "AUDIT_PROMPTS array not found in prisma/seed.ts").toBeGreaterThan(-1);

  // The seed loop sets `active: true` on every created prompt, so each `domain:`
  // entry inside the AUDIT_PROMPTS array is one active prompt. Scope the count to
  // the array body (up to the loop that consumes it) so unrelated references can't
  // skew it.
  const loopStart = source.indexOf("for (const prompt of AUDIT_PROMPTS)", arrayStart);
  const arrayBody = source.slice(arrayStart, loopStart === -1 ? undefined : loopStart);

  const matches = arrayBody.match(/domain:\s*AuditDomain\./g);
  return matches?.length ?? 0;
}

describe("audit domain count invariant", () => {
  it("DEFAULT_AUDIT_DOMAIN_COUNT matches the number of active prompts seeded", () => {
    const seededActiveCount = countSeededActivePrompts();

    expect(seededActiveCount).toBe(16);
    expect(DEFAULT_AUDIT_DOMAIN_COUNT).toBe(seededActiveCount);
  });
});

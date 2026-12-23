import { describe, expect, it } from "vitest";

import { promptSeedModeFromArgv } from "@/lib/audit/seed-prompts";

// The self-hosted `migrate` service seeds with
// `--keep-existing-prompts` on every start, so an admin's prompt edit survives
// a restart. `npm run db:seed` passes no flag and refreshes.
describe("promptSeedModeFromArgv", () => {
  it("keeps existing prompts when the flag is passed", () => {
    expect(promptSeedModeFromArgv(["node", "prisma/seed.ts", "--keep-existing-prompts"])).toBe(
      "keep-existing"
    );
  });

  it("finds the flag among other arguments", () => {
    expect(
      promptSeedModeFromArgv(["node", "prisma/seed.ts", "--verbose", "--keep-existing-prompts", "x"])
    ).toBe("keep-existing");
  });

  it("refreshes when no flag is passed", () => {
    expect(promptSeedModeFromArgv(["node", "prisma/seed.ts"])).toBe("refresh");
  });

  it("refreshes on a look-alike flag", () => {
    expect(promptSeedModeFromArgv(["node", "prisma/seed.ts", "--keep-existing"])).toBe("refresh");
    expect(promptSeedModeFromArgv(["node", "prisma/seed.ts", "--keep-existing-prompts=false"])).toBe(
      "refresh"
    );
  });
});

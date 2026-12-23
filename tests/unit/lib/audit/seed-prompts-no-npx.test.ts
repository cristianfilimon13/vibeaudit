// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `npx` reads the `.npmrc` of the audited repo, so a prompt that asks for
// `npx <tool>` lets that repo choose the registry the tool comes from. A version
// pin does not fix that, so the prompts never ask for it.
//
// `prisma/seed.ts` runs the seed at module load. The test mocks the database
// client, the prompt writer and the catalog, imports the seed, and reads the
// prompts the seed hands to `seedPrompt`.

const seeded = vi.hoisted(() => {
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  return { prompts: [] as Array<{ name: string; content: string }>, done, resolveDone };
});

vi.mock("dotenv", () => ({ default: { config: vi.fn() } }));

vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: class {},
}));

vi.mock("@/generated/prisma", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/generated/prisma")>();
  return {
    ...actual,
    PrismaClient: class {
      $disconnect() {
        seeded.resolveDone();
        return Promise.resolve();
      }
    },
  };
});

vi.mock("@/lib/audit/seed-prompts", () => ({
  promptSeedModeFromArgv: () => "refresh",
  seedPrompt: vi.fn(async (_prisma: unknown, prompt: { name: string; content: string }) => {
    seeded.prompts.push(prompt);
    return "created";
  }),
}));

vi.mock("@/lib/checklist/catalog/load", () => ({
  loadCatalogFiles: vi.fn(async () => []),
  seedCatalog: vi.fn(async () => ({ inserted: 0, unchanged: 0 })),
}));

describe("seeded audit prompts", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never ask the model to run a package through npx", async () => {
    await import("../../../../prisma/seed");
    await seeded.done;

    expect(seeded.prompts.length).toBeGreaterThan(0);
    const withNpx = seeded.prompts
      .filter((prompt) => /\bnpx\b/.test(prompt.content))
      .map((prompt) => prompt.name);
    expect(withNpx).toEqual([]);
  });
});

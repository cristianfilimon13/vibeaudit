import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { dbClient } from "../setup";
import { ensureGraphFresh } from "@/lib/audit/graph/fresh";

vi.mock("@/lib/github/repo-manager", () => ({ resolveLocalPath: () => "/unused" }));
vi.mock("@/lib/repo/git-head", () => ({ readRepoRootHeadSha: async () => "a".repeat(40) }));
vi.mock("@/lib/audit/graph/sqlite", () => ({ isGraphStoreCurrent: async () => false }));
vi.mock("@/lib/audit/graph/indexer", () => ({ indexRepo: vi.fn() }));

it("never commits INDEXING without its recovery row when starting an inline index fails", async () => {
  // The lock owns a separate connection, so it needs a committed fixture.
  const dir = await mkdtemp(join(tmpdir(), "graph-fresh-"));
  vi.stubEnv("CLONE_BASE_DIR", dir);
  const id = crypto.randomUUID();
  try {
    await dbClient.user.create({
      data: {
        id, email: `fresh-${id}@example.com`,
        projects: { create: { id, name: id, slug: id, repoPath: dir, repoStatus: "READY" } },
      },
    });
    // A missing audit run forces PostgreSQL to reject the second write.
    await expect(ensureGraphFresh(id, crypto.randomUUID())).rejects.toMatchObject({ code: "P2003" });
    expect(await dbClient.project.findUniqueOrThrow({
      where: { id }, select: { repoStatus: true, graphIndexRuns: true },
    })).toEqual({ repoStatus: "READY", graphIndexRuns: [] });
  } finally {
    vi.unstubAllEnvs();
    await dbClient.project.deleteMany({ where: { id, userId: id } });
    await dbClient.user.deleteMany({ where: { id } });
    await rm(dir, { recursive: true, force: true });
  }
});

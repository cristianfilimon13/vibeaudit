import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withTx, type TxClient } from "../helpers/tx-fixture";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import { sweepCloneDirs } from "@/lib/retention/technical";

const state = vi.hoisted(() => ({
  client: null as TxClient | null,
  beforeLock: null as ((id: string) => Promise<void>) | null,
}));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.client; } }));
vi.mock("@/lib/logger", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/github/repo-manager", async (original) => ({
  ...(await original<typeof import("@/lib/github/repo-manager")>()),
  clearProjectCloneMarkers: vi.fn(),
}));
vi.mock("@/lib/queue/project-lock", async (original) => {
  const actual = await original<typeof import("@/lib/queue/project-lock")>();
  return {
    ...actual,
    acquireProjectLock: async (id: string) => {
      await state.beforeLock?.(id);
      return actual.acquireProjectLock(id);
    },
  };
});

let base: string;
const now = new Date();
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "retention-lock-"));
  vi.stubEnv("CLONE_BASE_DIR", base);
  vi.stubEnv("AUTH_SECRET", "retention-tests-use-this-stub-only");
});
afterEach(async () => {
  state.client = state.beforeLock = null;
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

async function fixture(tx: TxClient, kind: "deleted" | "waiting" | "idle") {
  state.client = tx;
  const user = await tx.user.create({ data: { email: `sweep-${crypto.randomUUID()}@example.com` } });
  const project = await tx.project.create({
    data: {
      userId: user.id, name: "Example", slug: "sample", repoPath: "/unused",
      deletedAt: kind === "deleted" ? ago(1) : null,
    },
  });
  await tx.auditRun.create({
    data: {
      projectId: project.id, slug: "old",
      status: kind === "waiting" ? "AWAITING_CHECKLIST_APPROVAL" : "COMPLETED",
      updatedAt: ago(kind === "deleted" ? 1 : 15),
    },
  });
  const dirs = [join(base, "fs", project.id), join(base, "graphs", project.id)];
  if (kind === "deleted") dirs.push(join(base, project.id));
  await Promise.all(dirs.map((dir) => mkdir(dir, { recursive: true })));
  return { id: project.id, dirs };
}

it("cleans both managed copies and the graph immediately after deletion", () => withTx(async (tx) => {
  const { dirs } = await fixture(tx, "deleted");
  await sweepCloneDirs(now);
  for (const dir of dirs) await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
}));

it("keeps a checkout waiting for checklist approval beyond the idle window", () => withTx(async (tx) => {
  const { dirs } = await fixture(tx, "waiting");
  await sweepCloneDirs(now);
  for (const dir of dirs) await expect(stat(dir)).resolves.toBeTruthy();
}));

it("skips an in-use checkout and removes it on the next sweep", () => withTx(async (tx) => {
  const { id, dirs } = await fixture(tx, "idle");
  const lock = await acquireProjectLock(id);
  try {
    expect(lock.held).toBe(true);
    await sweepCloneDirs(now);
    for (const dir of dirs) await expect(stat(dir)).resolves.toBeTruthy();
  } finally {
    await lock.release();
  }
  await sweepCloneDirs(now);
  for (const dir of dirs) await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
}));

it("rechecks a project that gained a run after the batch read", () => withTx(async (tx) => {
  const { id, dirs } = await fixture(tx, "idle");
  const beforeLock = vi.fn(async (candidate: string) => {
    if (candidate === id) {
      await tx.auditRun.create({ data: { projectId: id, slug: "new", status: "PENDING" } });
    }
  });
  state.beforeLock = beforeLock;
  await sweepCloneDirs(now);
  expect(beforeLock).toHaveBeenCalledWith(id);
  for (const dir of dirs) await expect(stat(dir)).resolves.toBeTruthy();
}));

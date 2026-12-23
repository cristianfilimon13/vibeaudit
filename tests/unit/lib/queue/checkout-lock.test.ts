// @vitest-environment node
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reserveCheckout } from "@/lib/queue/checkout-lock";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "checkout-lock-"));
  vi.stubEnv("CLONE_BASE_DIR", root);
  vi.stubEnv("AUDIT_GRAPH_INDEXING_ENABLED", "false");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("excludes the same checkout until close, then reuses the lock file", async () => {
  const first = await reserveCheckout("one");
  if (!first) throw new Error("first checkout unavailable");
  const dir = join(root, ".locks");
  const [key] = await readdir(dir);
  const path = join(dir, key);
  const { ino } = await stat(path);
  try {
    expect(await reserveCheckout("one")).toBeNull();
    const other = await reserveCheckout("two");
    expect(other).not.toBeNull();
    other?.close();
  } finally {
    first.close();
  }

  const next = await reserveCheckout("one");
  try {
    expect(next).not.toBeNull();
    expect((await stat(path)).ino).toBe(ino);
  } finally {
    next?.close();
  }
});

it("propagates storage errors instead of reporting a busy checkout", async () => {
  await writeFile(join(root, ".locks"), "not a directory");
  await expect(reserveCheckout("one")).rejects.toMatchObject({ code: "EEXIST" });
});

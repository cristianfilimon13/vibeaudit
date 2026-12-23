import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { getRepoSizeBytes } from "@/lib/audit/graph/repo-size";

it("stops a nested size walk on cancellation even when a file also disappears", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "size-walk-"));
  const stop = new AbortController();
  try {
    const nested = path.join(dir, "nested");
    await fs.mkdir(nested);
    await fs.writeFile(path.join(nested, "one.ts"), "first");
    await fs.writeFile(path.join(nested, "two.ts"), "second");
    const stat = vi.spyOn(fs, "stat").mockImplementationOnce(async () => {
      stop.abort(new Error("canceled while walking"));
      throw new Error("disappeared");
    });
    await expect(getRepoSizeBytes(dir, stop.signal)).rejects.toThrow("canceled while walking");
    expect(stat).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

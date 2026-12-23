import { describe, expect, it } from "vitest";

import { takeFirstAllowed } from "@/lib/repo/fs-browse";

const names = (count: number) =>
  Array.from({ length: count }, (_, index) => `repo-${String(index).padStart(4, "0")}`);

/** A check that counts its calls and the most calls in flight at once. */
function countingCheck(allow: (name: string) => boolean = () => true) {
  const stats = { calls: 0, inFlight: 0, maxInFlight: 0 };
  const check = async (name: string) => {
    stats.calls += 1;
    stats.inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    await Promise.resolve();
    stats.inFlight -= 1;
    return allow(name) ? name : null;
  };
  return { check, stats };
}

// The folder browser resolves each child with realpath() and stat(). The cap
// must bound that work, not only the reply: a folder with thousands of
// subfolders must not cost two syscalls for each of them.
describe("takeFirstAllowed", () => {
  it("stops checking once it has one more than the limit", async () => {
    const { check, stats } = countingCheck();

    const result = await takeFirstAllowed(names(700), check, 500, 32);

    expect(result.items).toEqual(names(500));
    expect(result.truncated).toBe(true);
    expect(stats.calls).toBeLessThanOrEqual(501 + 31);
  });

  it("never runs more checks at once than the batch size", async () => {
    const { check, stats } = countingCheck();

    await takeFirstAllowed(names(200), check, 500, 32);

    expect(stats.maxInFlight).toBeLessThanOrEqual(32);
  });

  it("skips refused names and keeps the input order", async () => {
    const { check } = countingCheck((name) => Number(name.slice(5)) % 2 === 0);

    const result = await takeFirstAllowed(names(10), check, 3, 4);

    expect(result.items).toEqual(["repo-0000", "repo-0002", "repo-0004"]);
    expect(result.truncated).toBe(true);
  });

  it("is not truncated when exactly the limit is allowed", async () => {
    const { check } = countingCheck();

    const result = await takeFirstAllowed(names(500), check, 500, 32);

    expect(result.items).toHaveLength(500);
    expect(result.truncated).toBe(false);
  });
});

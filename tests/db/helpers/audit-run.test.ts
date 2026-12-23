/**
 * The fixture itself: other files of the same worker must not see what it set, and
 * a seed that fails must leave nothing, because its caller gets no `cleanup`.
 */
import * as fs from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditDomain } from "@/generated/prisma";
import { dbClient } from "../setup";
import { seedAuditRun, type SeededAuditRun } from "./audit-run";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, writeFileSync: vi.fn(original.writeFileSync) };
});

const NAMES = ["NODE_ENV", "ALLOW_FILESYSTEM_PROJECTS", "FS_PROJECT_ROOT", "CLONE_BASE_DIR"] as const;
const env = () => Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));

const runs: SeededAuditRun[] = [];

afterEach(async () => {
  for (const run of runs.splice(0)) await run.cleanup();
  vi.unstubAllEnvs();
});

async function seed(domain: AuditDomain): Promise<SeededAuditRun> {
  const run = await seedAuditRun([domain]);
  runs.push(run);
  return run;
}

describe("seedAuditRun", { timeout: 30_000 }, () => {
  it("restores the environment when the last fixture is cleaned up", async () => {
    vi.stubEnv("FS_PROJECT_ROOT", "/tmp/set-by-the-caller");
    vi.stubEnv("CLONE_BASE_DIR", undefined);
    const before = env();

    const first = await seed("SECURITY");
    const second = await seed("TESTING");
    const during = env();
    expect(during).toMatchObject({ NODE_ENV: "test", ALLOW_FILESYSTEM_PROJECTS: "true" });
    await first.cleanup();
    expect(env()).toEqual(during);
    expect(fs.existsSync(during.CLONE_BASE_DIR!)).toBe(true);

    await second.cleanup();
    expect(env()).toEqual(before);
    expect(fs.existsSync(during.CLONE_BASE_DIR!)).toBe(false);
  });

  it("leaves no rows, no folder and no setting when a file cannot be written", async () => {
    const before = env();
    const count = async () => [await dbClient.user.count(), await dbClient.auditPrompt.count()];
    const rows = await count();
    let file = "";
    vi.mocked(fs.writeFileSync).mockImplementationOnce((target) => {
      file = String(target);
      throw new Error("disk full");
    });

    await expect(seedAuditRun(["SECURITY"])).rejects.toThrow("disk full");

    expect(file).toContain("/sources/");
    expect(fs.existsSync(file.slice(0, file.indexOf("/sources/")))).toBe(false);
    expect(await count()).toEqual(rows);
    expect(env()).toEqual(before);
  });

  it("restores the environment when the rows cannot be written", async () => {
    const before = env();

    await expect(seedAuditRun(["NO_SUCH_DOMAIN" as AuditDomain])).rejects.toThrow();

    expect(env()).toEqual(before);
  });
});

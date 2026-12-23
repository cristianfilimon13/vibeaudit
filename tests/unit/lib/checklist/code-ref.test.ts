// @vitest-environment node
/** Which code a version saw: git HEAD or a snapshot hash. */
import { mkdirSync, mkdtempSync, promises as fs, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { simpleGit } from "simple-git";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { scrubProcessEnv } from "../../../scrubbed-env";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { computeCodeRef } from "@/lib/checklist/code-ref";
import { log } from "@/lib/logger";

let root: string;
let restoreEnv: () => Promise<void>;
// computeCodeRef and the test's own simple-git run real git: it gets no host
// credential, no host git config or hook, and no GIT_DIR from a hook.
beforeAll(async () => {
  restoreEnv = await scrubProcessEnv();
});
afterAll(async () => {
  await restoreEnv();
});
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-code-ref-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, content: string, mtimeSec = 1_700_000_000): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  utimesSync(full, mtimeSec, mtimeSec);
}

describe("computeCodeRef", () => {
  it("git repo root with a commit → HEAD sha", async () => {
    write("a.ts", "export const a = 1;\n");
    const git = simpleGit(root, { allowConfig: ["commit.gpgsign"] });
    await git.init();
    await git.addConfig("user.email", "test@example.com");
    await git.addConfig("user.name", "Test");
    await git.addConfig("commit.gpgsign", "false");
    await git.add(["a.ts"]);
    await git.commit("init");
    const head = (await git.revparse(["HEAD"])).trim();

    await expect(computeCodeRef(root, ["a.ts"])).resolves.toEqual({ codeRef: head, codeRefKind: "git_sha" });
  });

  it("no git → content_hash over sorted (path, size, mtime), order-independent", async () => {
    write("b.ts", "b");
    write("a.ts", "aa");
    const first = await computeCodeRef(root, ["b.ts", "a.ts"]);
    expect(first.codeRefKind).toBe("content_hash");
    expect(first.codeRef).toMatch(/^[0-9a-f]{64}$/);
    await expect(computeCodeRef(root, ["a.ts", "./b.ts"])).resolves.toEqual(first);
  });

  it("content_hash changes with size or mtime", async () => {
    write("a.ts", "aa");
    const before = await computeCodeRef(root, ["a.ts"]);
    write("a.ts", "aa", 1_700_000_100);
    const touched = await computeCodeRef(root, ["a.ts"]);
    write("a.ts", "aaa", 1_700_000_100);
    const grown = await computeCodeRef(root, ["a.ts"]);
    expect(new Set([before.codeRef, touched.codeRef, grown.codeRef]).size).toBe(3);
  });

  it("a folder inside another git repo is not that repo: content_hash", async () => {
    write("sub/a.ts", "aa");
    await simpleGit(root).init();
    await expect(computeCodeRef(path.join(root, "sub"), ["a.ts"])).resolves.toMatchObject({
      codeRefKind: "content_hash",
    });
  });

  it("git repo without a commit → content_hash", async () => {
    write("a.ts", "aa");
    await simpleGit(root).init();
    await expect(computeCodeRef(root, ["a.ts"])).resolves.toMatchObject({ codeRefKind: "content_hash" });
  });

  it("content_hash: a file removed between its resolve and its stat counts as missing", async () => {
    write("a.ts", "aa");
    const missingFromStart = await computeCodeRef(root, ["a.ts", "racy.ts"]);
    write("racy.ts", "r");
    const realStat = fs.stat.bind(fs);
    // The file disappears right before the hash stats it.
    const statSpy = vi.spyOn(fs, "stat").mockImplementation(async (target, ...rest) => {
      if (String(target).endsWith(`${path.sep}racy.ts`)) {
        rmSync(String(target), { force: true });
      }
      return realStat(target, ...rest);
    });

    try {
      await expect(computeCodeRef(root, ["a.ts", "racy.ts"])).resolves.toEqual(missingFromStart);
      expect(log.warn).toHaveBeenCalledWith(
        "[Checklist] file gone between its resolve and its stat; hashed as missing",
        { file: "racy.ts" }
      );
    } finally {
      statSpy.mockRestore();
    }
  });

  it("content_hash: a ../ path or a symlink out of the repo counts as missing and is never stat'ed", async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-code-ref-outside-"));
    try {
      write("a.ts", "aa");
      writeFileSync(path.join(outside, "secret.ts"), "s");
      utimesSync(path.join(outside, "secret.ts"), 1_700_000_000, 1_700_000_000);
      symlinkSync(path.join(outside, "secret.ts"), path.join(root, "link.ts"));
      const files = ["a.ts", "link.ts", `../${path.basename(outside)}/secret.ts`];

      const before = await computeCodeRef(root, files);
      expect(before.codeRefKind).toBe("content_hash");

      // The outside file changes: a hash that read it would change too.
      writeFileSync(path.join(outside, "secret.ts"), "a much longer secret");
      utimesSync(path.join(outside, "secret.ts"), 1_700_000_500, 1_700_000_500);
      await expect(computeCodeRef(root, files)).resolves.toEqual(before);

      // Gone altogether: the same "missing" entry, never an error.
      rmSync(path.join(outside, "secret.ts"));
      await expect(computeCodeRef(root, files)).resolves.toEqual(before);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

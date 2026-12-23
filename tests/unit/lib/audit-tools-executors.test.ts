import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeGlob } from "@/lib/audit/tools/executors/glob";
import { executeGrep } from "@/lib/audit/tools/executors/grep";
import { executeLS } from "@/lib/audit/tools/executors/ls";
import { executeRead } from "@/lib/audit/tools/executors/read";

// Exercise real files and observe both direct reads and descriptor reads.
vi.mock("fs/promises", async (importActual) => {
  const actual = await importActual<typeof import("fs/promises")>();
  const mocked = { ...actual, readFile: vi.fn(actual.readFile), open: vi.fn(actual.open), stat: vi.fn(actual.stat) };
  return { ...mocked, default: mocked };
});

const MIB = 1024 * 1024;

let previousRipgrepPath: string | undefined;
const repos: string[] = [];

beforeEach(() => {
  vi.mocked(readFile).mockClear();
  previousRipgrepPath = process.env.RIPGREP_PATH;
  process.env.RIPGREP_PATH = "/definitely/missing/rg";
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (previousRipgrepPath === undefined) {
    delete process.env.RIPGREP_PATH;
  } else {
    process.env.RIPGREP_PATH = previousRipgrepPath;
  }
  await Promise.all(repos.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("audit tool executors", () => {
  it("refuses Grep when ripgrep is not installed", async () => {
    const repo = await mkRepo();
    await writeFile(join(repo, "auth.ts"), "const token = 'secret';\n");

    await expect(
      executeGrep({ pattern: "token", path: "." }, { repoPath: repo, graphDbPath: null })
    ).rejects.toThrow("ripgrep is not installed");
  });

  it("refuses Glob when ripgrep is not installed", async () => {
    const repo = await mkRepo();
    await writeFile(join(repo, "app.ts"), "export const app = true;");

    await expect(
      executeGlob({ pattern: "*.ts", path: "." }, { repoPath: repo, graphDbPath: null })
    ).rejects.toThrow("ripgrep is not installed");
  });

  // The pattern comes from the model. A backtracking pattern in a JavaScript
  // regex blocks the worker, so no executor may build one.
  it("never builds a RegExp from a model pattern when ripgrep is not installed", async () => {
    const repo = await mkRepo();
    await writeFile(join(repo, "needle-a.ts"), "needle\n");
    const sources = recordRegExpSources();

    await Promise.allSettled([
      executeGrep({ pattern: "needle(a+)+$", path: "." }, { repoPath: repo, graphDbPath: null }),
      executeGrep({ pattern: "x", path: ".", glob: "needle-*.ts" }, { repoPath: repo, graphDbPath: null }),
      executeGlob({ pattern: "needle-*.ts", path: "." }, { repoPath: repo, graphDbPath: null }),
    ]);

    expect(sources.filter((source) => source.includes("needle"))).toEqual([]);
  });

  // Bug: grep-tool-pattern-flag-injection-rce. The pattern comes from the model,
  // so a prompt-injected repo controls it. Passed positionally, "--pre=sh" became a
  // ripgrep flag and ran `sh <file>` on every file of the audited repo.
  it("passes the grep pattern to ripgrep as a value, never as a flag", async () => {
    const repo = await mkRepo();
    const { rgPath, argvFile } = await mkArgvRecordingRipgrep();
    process.env.RIPGREP_PATH = rgPath;

    await executeGrep({ pattern: "--pre=sh", path: "." }, { repoPath: repo, graphDbPath: null });

    const argv = (await readFile(argvFile, "utf8")).split("\n").filter(Boolean);
    const patternIndex = argv.indexOf("--pre=sh");
    expect(patternIndex).toBeGreaterThan(0);
    expect(argv[patternIndex - 1]).toBe("-e");
    const endOfFlags = argv.indexOf("--");
    expect(endOfFlags).toBeGreaterThan(patternIndex);
    expect(argv.slice(endOfFlags + 1)).toHaveLength(1);
  });

  it("blocks traversal for every filesystem tool", async () => {
    const parent = await mkRepo();
    const repo = join(parent, "repo");
    await mkdir(repo);
    await writeFile(join(parent, "secret.ts"), "secret");

    await expect(executeRead({ path: "../secret.ts" }, { repoPath: repo, graphDbPath: null })).rejects.toThrow(
      "outside repository"
    );
    await expect(executeGlob({ pattern: "*.ts", path: ".." }, { repoPath: repo, graphDbPath: null })).rejects.toThrow(
      "outside repository"
    );
    await expect(executeGrep({ pattern: "secret", path: ".." }, { repoPath: repo, graphDbPath: null })).rejects.toThrow(
      "outside repository"
    );
    await expect(executeLS({ path: ".." }, { repoPath: repo, graphDbPath: null })).rejects.toThrow(
      "outside repository"
    );
  });

  it("refuses binary files in Read", async () => {
    const repo = await mkRepo();
    await writeFile(join(repo, "image.png"), Buffer.from([0x89, 0x50, 0x00, 0x47]));

    await expect(executeRead({ path: "image.png" }, { repoPath: repo, graphDbPath: null })).rejects.toThrow(
      "binary"
    );
  });

  it("refuses a file over the size limit in Read before it reads the file", async () => {
    const repo = await mkRepo();
    await writeFile(join(repo, "bundle.js"), Buffer.alloc(5 * MIB, "a"));
    const handle = await open(join(repo, "bundle.js"), "r");
    try {
      const read = vi.spyOn(handle, "read");
      vi.mocked(open).mockResolvedValueOnce(handle);
      await expect(
        executeRead({ path: "bundle.js", offset: 0, limit: 1 }, { repoPath: repo, graphDbPath: null })
      ).rejects.toThrow(`File is too large to read (${5 * MIB} bytes, limit ${MIB})`);
      expect(read).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
      expect(handle.fd).toBe(-1);
    } finally {
      await handle.close();
    }
  });

  it("bounds an open file even when it grows after stat", async () => {
    const repo = await mkRepo();
    const file = join(repo, "growing.txt");
    await writeFile(file, "a");
    const small = await stat(file);
    const handle = await open(file, "r");
    try {
      await writeFile(file, Buffer.alloc(2 * MIB, "a"));
      vi.mocked(stat).mockResolvedValueOnce(small);
      vi.mocked(open).mockResolvedValueOnce(handle);
      vi.spyOn(handle, "stat").mockResolvedValueOnce(small);
      const read = handle.read.bind(handle);
      let bytes = 0;
      vi.spyOn(handle, "read").mockImplementation(async (...args) => {
        const result = await read(...args);
        bytes += result.bytesRead;
        return result;
      });
      await expect(executeRead({ path: "growing.txt" }, { repoPath: repo, graphDbPath: null })).rejects.toThrow("too large");
      expect(bytes).toBe(MIB + 1);
      expect(handle.fd).toBe(-1);
    } finally {
      await handle.close();
      vi.mocked(stat).mockReset();
      vi.mocked(open).mockReset();
    }
  });

  it("reads a file of exactly the size limit and refuses one byte more", async () => {
    const repo = await mkRepo();
    await writeFile(join(repo, "at-limit.txt"), Buffer.alloc(MIB, "a"));
    await writeFile(join(repo, "over-limit.txt"), Buffer.alloc(MIB + 1, "a"));

    await expect(
      executeRead({ path: "at-limit.txt" }, { repoPath: repo, graphDbPath: null })
    ).resolves.toContain("1: aaa");
    await expect(
      executeRead({ path: "over-limit.txt" }, { repoPath: repo, graphDbPath: null })
    ).rejects.toThrow(`(${MIB + 1} bytes, limit ${MIB})`);
  });

  it("lists a symlink to a folder as a link and does not follow it", async () => {
    const repo = await realpath(await mkRepo());
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "app.ts"), "x");
    await symlink(join(repo, "src"), join(repo, "linked"));

    const output = await executeLS({ path: "." }, { repoPath: repo, graphDbPath: null });

    const lines = output.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("link linked");
    expect(lines[1]).toMatch(/^dir {2}src\/ \d+B$/);
  });

  it("never shows the size of a symlink target in LS", async () => {
    const parent = await realpath(await mkRepo());
    const repo = join(parent, "repo");
    await mkdir(repo);
    await writeFile(join(parent, "outside.txt"), "a".repeat(4321));
    await writeFile(join(repo, "own.txt"), "abc");
    await symlink(join(parent, "outside.txt"), join(repo, "escape.txt"));

    const output = await executeLS({ path: "." }, { repoPath: repo, graphDbPath: null });

    expect(output.split("\n")).toEqual(["link escape.txt", "file own.txt 3B"]);
  });

  it("does not fail the whole LS call on a broken symlink", async () => {
    const repo = await mkRepo();
    await symlink(join(repo, "missing.ts"), join(repo, "broken.ts"));

    await expect(executeLS({ path: "." }, { repoPath: repo, graphDbPath: null })).resolves.toContain(
      "broken.ts"
    );
  });
});

async function mkRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vibeaudit-tools-"));
  repos.push(dir);
  return dir;
}

// Records the source of every RegExp built through the global constructor.
function recordRegExpSources(): string[] {
  const RealRegExp = globalThis.RegExp;
  const sources: string[] = [];
  const record = ([source]: unknown[]) => {
    sources.push(source instanceof RealRegExp ? source.source : String(source));
  };
  vi.stubGlobal(
    "RegExp",
    new Proxy(RealRegExp, {
      construct(target, args) {
        record(args);
        return Reflect.construct(target, args);
      },
      apply(target, thisArg, args) {
        record(args);
        return Reflect.apply(target, thisArg, args);
      },
    })
  );
  return sources;
}

// A stand-in ripgrep that records its argv (one arg per line) and exits 1, which
// executeGrep reads as "[No matches]".
async function mkArgvRecordingRipgrep(): Promise<{ rgPath: string; argvFile: string }> {
  const dir = await mkRepo();
  const rgPath = join(dir, "rg");
  const argvFile = join(dir, "argv.txt");
  await writeFile(
    rgPath,
    `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done > '${argvFile}'\nexit 1\n`,
    { mode: 0o755 }
  );
  return { rgPath, argvFile };
}

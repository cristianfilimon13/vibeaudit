// @vitest-environment node
/**
 * The deterministic project profile: the same
 * repo gives the same hash, the hints select the bound files (80-line heads,
 * ≤30 per entry), the stack comes from package.json, the docs excerpts are
 * picked and redacted, and nothing outside the walker is read.
 */
import { promises as fs, mkdtempSync, mkdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const walker = vi.hoisted(() => ({ extra: [] as string[] }));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
// `extra` stands for a file the walker listed that a symlink replaced before the read.
vi.mock("@/lib/audit/context-builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit/context-builder")>();
  return {
    ...actual,
    listRepoFiles: async (repoPath: string) => [...(await actual.listRepoFiles(repoPath)), ...walker.extra].sort(),
  };
});

import {
  applicableHints,
  buildProjectProfile,
  DOC_MAX_CHARS,
  HINT_HEAD_LINES,
  HINT_MAX_FILES_PER_ENTRY,
  PROFILE_SELECTOR_VERSION,
} from "@/lib/checklist/compile/profile";
import { log } from "@/lib/logger";

const FIXTURE = path.resolve(__dirname, "../../../fixtures/checklist/validator/repo");
const NO_GRAPH = { graphDbPath: null };
const READ_LIMIT = 256 * 1024;
const LARGE_FILE_SIZE = 10 * 1024 * 1024;

const ROUTES_ENTRY = {
  checkKey: "SEC-T06-ROUTES",
  bindingSpec: {
    binds: [
      {
        name: "apiRoutes",
        kind: "glob",
        hints: { nextjs: "{app,src/app}/**/route.{ts,js}", python: "**/views.py" },
      },
    ],
    languages: ["ts"],
  },
};

const GUARD_ENTRY = {
  checkKey: "SEC-T06-GUARD",
  bindingSpec: {
    binds: [{ name: "guards", kind: "symbol", hints: { nextjs: "requireAuth | getServerSession" } }],
    languages: ["ts"],
  },
};

let tmp: string;

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-profile-"));
  writeFileSync(
    path.join(tmp, "package.json"),
    JSON.stringify({ dependencies: { next: "16.0.0" }, devDependencies: { typescript: "5" } })
  );
  writeFileSync(path.join(tmp, "CLAUDE.md"), "# Rules\nEvery route calls requireAuth.\nOPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456\n");
  writeFileSync(path.join(tmp, ".env"), "SECRET_TOKEN=do-not-read\n");
  mkdirSync(path.join(tmp, "docs/00_reference/decisions"), { recursive: true });
  writeFileSync(path.join(tmp, "docs/00_reference/decisions/ADR-01-auth.md"), "# ADR-01\nAll routes are private.\n");
  writeFileSync(path.join(tmp, "docs/notes.md"), "not a decision\n");
  for (let i = 0; i < HINT_MAX_FILES_PER_ENTRY + 5; i += 1) {
    const dir = path.join(tmp, `app/api/r${String(i).padStart(2, "0")}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "route.ts"),
      Array.from({ length: HINT_HEAD_LINES + 20 }, (_, line) => `// line ${line + 1}`).join("\n")
    );
  }
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function buildGraph(dbPath: string, rows: Array<{ path: string; name: string }>): void {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL);
             CREATE TABLE symbols (id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
                                   start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, exported INTEGER NOT NULL DEFAULT 0);`);
    for (const row of rows) {
      const fileId = db.prepare("INSERT INTO files (path) VALUES (?)").run(row.path).lastInsertRowid;
      db.prepare(
        "INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, 'function', 1, 2, 1)"
      ).run(fileId, row.name);
    }
  } finally {
    db.close();
  }
}

describe("buildProjectProfile", () => {
  it("gives the same hash for the same repo, whatever the entry order", async () => {
    const first = await buildProjectProfile(FIXTURE, [ROUTES_ENTRY, GUARD_ENTRY], NO_GRAPH);
    const second = await buildProjectProfile(FIXTURE, [GUARD_ENTRY, ROUTES_ENTRY], NO_GRAPH);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(second.hash).toBe(first.hash);
    expect(second).toEqual(first);
    expect(first.selectorVersion).toBe(PROFILE_SELECTOR_VERSION);
  });

  it("changes the hash when the bound entries change", async () => {
    const both = await buildProjectProfile(FIXTURE, [ROUTES_ENTRY, GUARD_ENTRY], NO_GRAPH);
    const one = await buildProjectProfile(FIXTURE, [ROUTES_ENTRY], NO_GRAPH);
    expect(one.hash).not.toBe(both.hash);
  });

  it("uses every hint when no manifest names the stack, and finds symbol hints as text", async () => {
    const profile = await buildProjectProfile(FIXTURE, [ROUTES_ENTRY, GUARD_ENTRY], NO_GRAPH);
    expect(profile.stack).toEqual([]);
    expect(profile.hintFiles[ROUTES_ENTRY.checkKey].map((f) => f.path)).toEqual([
      "src/app/api/health/route.ts",
      "src/app/api/items/route.ts",
      "src/app/api/orders/route.ts",
      "src/app/api/users/route.ts",
    ]);
    expect(profile.hintFiles[GUARD_ENTRY.checkKey].map((f) => f.path)).toEqual([
      "src/app/api/items/route.ts",
      "src/app/api/orders/route.ts",
      "src/app/api/users/route.ts",
      "src/lib/auth.ts",
    ]);
    expect(profile.symbols).toEqual([]);
    expect(profile.docs).toEqual({});
  });

  it("detects the stack, caps hint files and heads, and redacts the docs", async () => {
    const profile = await buildProjectProfile(tmp, [ROUTES_ENTRY], NO_GRAPH);
    expect(profile.stack).toEqual(["nextjs", "node", "typescript"]);

    const bound = profile.hintFiles[ROUTES_ENTRY.checkKey];
    expect(bound).toHaveLength(HINT_MAX_FILES_PER_ENTRY);
    expect(bound[0].head.split("\n")).toHaveLength(HINT_HEAD_LINES);

    expect(Object.keys(profile.docs).sort()).toEqual(["CLAUDE.md", "docs/00_reference/decisions/ADR-01-auth.md"]);
    expect(profile.docs["CLAUDE.md"]).toContain("Every route calls requireAuth.");
    expect(profile.docs["CLAUDE.md"]).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(profile.files).not.toContain(".env");
  });

  it("skips both 10 MiB manifests before a whole-file read and continues profiling", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-profile-manifests-"));
    try {
      const manifests = ["package.json", "pyproject.toml"];
      for (const file of manifests) {
        writeFileSync(path.join(repo, file), "{}");
        truncateSync(path.join(repo, file), LARGE_FILE_SIZE);
      }
      writeFileSync(path.join(repo, "AGENTS.md"), "Keep this last line");
      const readFile = vi.spyOn(fs, "readFile");
      const open = fs.open;
      const manifestReads = new Map<string, number>();
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        const name = path.basename(String(args[0]));
        if (!manifests.includes(name)) return handle;
        manifestReads.set(name, manifestReads.get(name) ?? 0);
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementation(async (...params) => {
          const result = await read(...params);
          manifestReads.set(name, (manifestReads.get(name) ?? 0) + result.bytesRead);
          return result;
        });
        return handle;
      });

      const profile = await buildProjectProfile(repo, [], NO_GRAPH);

      const reads = readFile.mock.calls.map(([file]) => path.basename(String(file)));
      for (const file of manifests) {
        expect(reads).not.toContain(file);
        expect(manifestReads.get(file)).toBe(0);
        expect(log.info).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ file }));
      }
      expect(profile.stack).toEqual([]);
      expect(profile.docs["AGENTS.md"]).toBe("Keep this last line");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("drops a document that grew between stat and read instead of sending a partial credential", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-profile-growth-"));
    try {
      const file = path.join(repo, "CLAUDE.md");
      const prefix = 'PASSWORD="begins here';
      writeFileSync(file, "x".repeat(prefix.length));
      const open = fs.open;
      let replaced = false;
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementationOnce(async (...params) => {
          writeFileSync(file, prefix + ' ends here"');
          replaced = true;
          return read(...params);
        });
        return handle;
      });
      const profile = await buildProjectProfile(repo, [], NO_GRAPH);
      expect(replaced).toBe(true);
      expect(profile.docs).toEqual({});
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("reserves hint slots for eligible paths even when rejected matches sort first", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-profile-hints-"));
    try {
      walker.extra = Array.from({ length: HINT_MAX_FILES_PER_ENTRY }, (_, i) => " " + i + ".ts");
      writeFileSync(path.join(repo, "z.ts"), "export const z = 1");
      const entry = { checkKey: "code", bindingSpec: { binds: [{ kind: "glob", hints: { node: "*.ts" } }] } };
      const profile = await buildProjectProfile(repo, [entry], NO_GRAPH);
      expect(profile.hintFiles.code).toEqual([{ path: "z.ts", head: "export const z = 1" }]);
    } finally {
      walker.extra = [];
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("reads at most 256 KiB of a 10 MiB doc shared with a hint, dropping a split line before redaction", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-profile-prefix-"));
    try {
      const file = "CLAUDE.md";
      const entry = { checkKey: "rules", bindingSpec: { binds: [{ kind: "glob", hints: { node: file } }] } };
      const start = "# Rules\nsk-test123456789abcdef\n";
      const split = 'PASSWORD="do not leak';
      const filler = "x".repeat(READ_LIMIT - start.length - split.length - 1);
      writeFileSync(path.join(repo, file), start + filler + " " + split + ' this"\n');
      truncateSync(path.join(repo, file), LARGE_FILE_SIZE);
      const readFile = vi.spyOn(fs, "readFile");
      const open = fs.open;
      let bytesRead = 0;
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementation(async (...params) => {
          const result = await read(...params);
          bytesRead += result.bytesRead;
          return result;
        });
        return handle;
      });

      const profile = await buildProjectProfile(repo, [entry], NO_GRAPH);

      expect(readFile).not.toHaveBeenCalled();
      expect(bytesRead).toBeGreaterThan(0);
      expect(bytesRead).toBeLessThanOrEqual(READ_LIMIT);
      const head = "# Rules\nsk-***REDACTED***\n";
      expect(profile.docs[file]).toBe(head);
      expect(profile.hintFiles.rules).toEqual([{ path: file, head }]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("redacts a quoted value across the document character cap and keeps the last complete line at EOF", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-profile-eof-"));
    try {
      const prefix = "a".repeat(DOC_MAX_CHARS - 16) + '\nPASSWORD="';
      writeFileSync(path.join(repo, "CLAUDE.md"), prefix + 'never reveal this"');
      const profile = await buildProjectProfile(repo, [], NO_GRAPH);
      expect(profile.docs["CLAUDE.md"]).toBe((prefix + '***REDACTED***"').slice(0, DOC_MAX_CHARS));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("reads the exported symbols from the graph store, never from a graph inside the repo", async () => {
    const store = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-profile-store-"));
    const repoGraph = path.join(tmp, ".audit-graph", "graph.sqlite");
    try {
      const storeDbPath = path.join(store, "graph.sqlite");
      buildGraph(storeDbPath, [{ path: "app/api/r00/route.ts", name: "GET" }]);
      buildGraph(repoGraph, [{ path: "app/api/r01/route.ts", name: "plantedInRepo" }]);

      const fromStore = await buildProjectProfile(tmp, [ROUTES_ENTRY], { graphDbPath: storeDbPath });
      expect(fromStore.symbols).toEqual([{ name: "GET", kind: "function", path: "app/api/r00/route.ts" }]);

      const noStore = await buildProjectProfile(tmp, [ROUTES_ENTRY], NO_GRAPH);
      expect(noStore.symbols).toEqual([]);
    } finally {
      rmSync(store, { recursive: true, force: true });
      rmSync(path.dirname(repoGraph), { recursive: true, force: true });
    }
  });

  it("reads a walker file that resolves outside the repo as missing, and builds the rest", async () => {
    const linked = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-profile-linked-"));
    const outside = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-profile-outside-"));
    try {
      writeFileSync(path.join(linked, "CLAUDE.md"), "# Rules\nInside the repo.\n");
      writeFileSync(path.join(outside, "secret.md"), "OUTSIDE SECRET\n");
      symlinkSync(path.join(outside, "secret.md"), path.join(linked, "ARCHITECTURE.md"));
      walker.extra = ["ARCHITECTURE.md"];

      const profile = await buildProjectProfile(linked, [ROUTES_ENTRY], NO_GRAPH);

      expect(profile.files).toEqual(["ARCHITECTURE.md", "CLAUDE.md"]);
      expect(profile.docs).toEqual({ "CLAUDE.md": "# Rules\nInside the repo.\n" });
    } finally {
      walker.extra = [];
      rmSync(linked, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("applicableHints", () => {
  const bind = { kind: "glob" as const, hints: { nextjs: "a/** | b/**", python: "c/**" } };

  it("keeps the hints of the detected stack", () => {
    expect(applicableHints(bind, ["nextjs", "node"])).toEqual(["a/**", "b/**"]);
  });

  it("falls back to every hint when the stack matches no key", () => {
    expect(applicableHints(bind, ["node"])).toEqual(["a/**", "b/**", "c/**"]);
  });
});

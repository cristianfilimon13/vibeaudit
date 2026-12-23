import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { indexWhyNotes } from "@/lib/audit/graph/why-notes";
import { openGraphDb } from "@/lib/audit/graph/sqlite";

describe("indexWhyNotes", () => {
  let tmpDir: string;
  let cloneBase: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "why-notes-"));
    // The graph store lives outside the repo, under the clone base dir.
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "why-notes-base-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(cloneBase, { recursive: true, force: true });
  });

  async function writeFile(rel: string, content: string): Promise<void> {
    const full = path.join(tmpDir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf-8");
  }

  it("does not publish an incomplete note scan after cancellation", async () => {
    await writeFile("src/a.ts", "// TODO: keep me");
    const db = await openGraphDb("p1");
    const stop = new AbortController();
    try {
      await indexWhyNotes(tmpDir, db);
      vi.spyOn(fs, "readFile").mockImplementationOnce(async () => {
        stop.abort(new Error("stop scanning"));
        throw new Error("interrupted");
      });
      await expect(indexWhyNotes(tmpDir, db, { signal: stop.signal })).rejects.toThrow("stop scanning");
      expect(db.prepare("SELECT COUNT(*) AS n FROM why_notes").get()).toEqual({ n: 1 });
    } finally {
      vi.restoreAllMocks();
      db.close();
    }
  });

  it("detects TS/JS NOTE/HACK/TODO comments and JSDoc tags", async () => {
    await writeFile(
      "src/foo.ts",
      [
        "// HACK: this should be refactored",
        "function foo() {}",
        "// TODO: missing types",
        "/** @deprecated use bar() */",
        "function legacy() {}",
        "// NOTE: see issue #42",
      ].join("\n")
    );

    const db = await openGraphDb("p1");
    const result = await indexWhyNotes(tmpDir, db);

    expect(result.filesScanned).toBeGreaterThan(0);
    expect(result.count).toBeGreaterThanOrEqual(4);

    const notes = db
      .prepare<[], { kind: string; line: number }>(
        "SELECT kind, line FROM why_notes ORDER BY line"
      )
      .all();

    const kinds = notes.map((n) => n.kind).sort();
    expect(kinds).toContain("HACK");
    expect(kinds).toContain("TODO");
    expect(kinds).toContain("NOTE");
    expect(kinds).toContain("JSDOC_DEPRECATED");

    db.close();
  });

  it("detects Python WHY/FIXME comments", async () => {
    await writeFile(
      "scripts/run.py",
      ["# WHY: rate-limit was added after incident #99", "# FIXME: handle empty input"].join("\n")
    );

    const db = await openGraphDb("p1");
    const result = await indexWhyNotes(tmpDir, db);

    expect(result.count).toBe(2);
    const kinds = db
      .prepare<[], { kind: string }>("SELECT kind FROM why_notes ORDER BY kind")
      .all()
      .map((n) => n.kind);
    expect(kinds).toEqual(["FIXME", "WHY"]);

    db.close();
  });

  it("skips ignored directories (node_modules, dist)", async () => {
    await writeFile("src/foo.ts", "// TODO: real code");
    await writeFile("node_modules/lib/index.js", "// TODO: nope");
    await writeFile("dist/bundle.js", "// HACK: nope");

    const db = await openGraphDb("p1");
    const result = await indexWhyNotes(tmpDir, db);

    expect(result.count).toBe(1);
    db.close();
  });

  it("skips a .audit-graph folder in the repo like any other dot folder", async () => {
    await writeFile("src/foo.ts", "// TODO: real code");
    await writeFile(".audit-graph/notes.ts", "// TODO: nope");
    await writeFile(".tooling/setup.ts", "// HACK: nope");

    const db = await openGraphDb("p1");
    const result = await indexWhyNotes(tmpDir, db);

    expect(result.count).toBe(1);
    const files = db
      .prepare<[], { path: string }>(
        "SELECT f.path FROM why_notes n JOIN files f ON f.id = n.file_id"
      )
      .all()
      .map((r) => r.path);
    expect(files).toEqual(["src/foo.ts"]);
    db.close();
  });

  // The walk skips links before it lists a file, so no fixture on disk reaches
  // the containment check with a path outside the root. The stubbed realpath()
  // gives the check its two sides directly.
  it("ignores a note whose real path is in a sibling folder that shares the root's prefix", async () => {
    await writeFile("a.ts", "// TODO: sibling");
    await writeFile("b.ts", "// TODO: real code");
    const db = await openGraphDb("p1");

    const realPaths = new Map([
      [tmpDir, "/repo"],
      [path.join(tmpDir, "a.ts"), "/repo-x/a.ts"],
      [path.join(tmpDir, "b.ts"), "/repo/b.ts"],
    ]);
    const realpath = vi.spyOn(fs, "realpath").mockImplementation(async (target) => {
      const resolved = realPaths.get(String(target));
      if (!resolved) throw new Error(`Unexpected realpath call: ${String(target)}`);
      return resolved;
    });
    try {
      await indexWhyNotes(tmpDir, db);
    } finally {
      realpath.mockRestore();
    }

    const files = db
      .prepare<[], { path: string }>(
        "SELECT f.path FROM why_notes n JOIN files f ON f.id = n.file_id"
      )
      .all()
      .map((r) => r.path);
    expect(files).toEqual(["b.ts"]);
    db.close();
  });

  it("skips binary extensions", async () => {
    await writeFile("src/note.ts", "// TODO: real");
    await fs.writeFile(path.join(tmpDir, "image.png"), Buffer.from([0, 1, 2]));

    const db = await openGraphDb("p1");
    const result = await indexWhyNotes(tmpDir, db);

    expect(result.count).toBe(1);
    db.close();
  });

  it("ignores TODO/HACK inside string literals with URL-style '//' (L8 regression)", async () => {
    await writeFile(
      "src/url.ts",
      [
        "const todoListUrl = \"https://example.com/todo\";",
        "const hackPath = \"https://docs.example.com/HACK\";",
        "function trick() { return \"a/*HACK in string*/b\"; }",
        "// TODO: this real comment SHOULD match",
      ].join("\n")
    );

    const db = await openGraphDb("p1");
    const result = await indexWhyNotes(tmpDir, db);

    expect(result.count).toBe(1);
    const note = db
      .prepare<[], { kind: string; line: number; text: string }>(
        "SELECT kind, line, text FROM why_notes"
      )
      .get();
    expect(note?.kind).toBe("TODO");
    expect(note?.line).toBe(4);
    db.close();
  });

  it("re-indexing clears prior notes (transactional)", async () => {
    await writeFile("a.ts", "// TODO: first");
    const db = await openGraphDb("p1");
    await indexWhyNotes(tmpDir, db);
    const c1 = (db.prepare("SELECT COUNT(*) as c FROM why_notes").get() as { c: number }).c;

    await fs.writeFile(path.join(tmpDir, "a.ts"), "// TODO: first\n// HACK: second", "utf-8");
    await indexWhyNotes(tmpDir, db);
    const c2 = (db.prepare("SELECT COUNT(*) as c FROM why_notes").get() as { c: number }).c;

    expect(c1).toBe(1);
    expect(c2).toBe(2);
    db.close();
  });
});

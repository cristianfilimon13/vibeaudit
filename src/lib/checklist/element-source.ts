/**
 * The independent element count.
 *
 * The count never comes from the rule under test:
 *   - `glob`: `picomatch` over the walker's file list — one element per file;
 *   - `graph`: `symbols ⋈ files` in the project's graph store — one element
 *     per symbol of `symbolKind` in a file matching `pathGlob`. No store
 *     (`graphDbPath = null`) or no graph in it → `null`: the caller skips
 *     `LOW_COVERAGE` and writes `elementsExpected = null`;
 *   - `none`: `{ count: 0, files: [] }`.
 */
import { promises as fs } from "node:fs";

import Database from "better-sqlite3";
import picomatch from "picomatch";

import { normalizePath } from "@/lib/audit/lineage/key";

import type { ElementSource } from "./types";

export type ElementCount = { count: number; files: string[] };

export async function countElementSource(
  source: ElementSource,
  ctx: { repoPath: string; files: string[]; graphDbPath: string | null }
): Promise<ElementCount | null> {
  switch (source.kind) {
    case "none":
      return { count: 0, files: [] };
    case "glob": {
      const isMatch = compileGlob(source.pattern);
      const files = uniqueSorted(ctx.files.filter(isMatch));
      return { count: files.length, files };
    }
    case "graph":
      return countGraphSymbols(ctx.graphDbPath, source.symbolKind, source.pathGlob, ctx.files);
  }
}

function compileGlob(pattern: string): (file: string) => boolean {
  // `dot: true`: a dot-dir the walker kept (`.github`) is a real place in the repo.
  const isMatch = picomatch(normalizePath(pattern), { dot: true });
  // Normalizing a walker name (e.g. a literal backslash) must not select a different file.
  return (file) => normalizePath(file) === file && isMatch(file);
}

async function countGraphSymbols(
  dbPath: string | null,
  symbolKind: string,
  pathGlob: string,
  files: string[]
): Promise<ElementCount | null> {
  if (dbPath === null || !(await fileExists(dbPath))) return null;

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db
      .prepare<[string], { path: string }>(
        `SELECT f.path AS path
           FROM symbols s
           JOIN files f ON f.id = s.file_id
          WHERE s.kind = ?`
      )
      .all(symbolKind);
    const isMatch = compileGlob(pathGlob);
    const known = new Set(files);
    const matched = rows.map((row) => row.path).filter((file) => known.has(file) && isMatch(file));
    return { count: matched.length, files: uniqueSorted(matched) };
  } finally {
    db.close();
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch (error) {
    if (isErrnoCode(error, "ENOENT", "ENOTDIR")) return false;
    throw error;
  }
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isErrnoCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string" &&
    codes.includes((error as { code: string }).code)
  );
}

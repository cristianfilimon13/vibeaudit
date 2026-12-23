/**
 * The project profile. Deterministic, no LLM.
 *
 * The profile is the whole input of the compile prompts:
 *   - `files`: the repo walker's list (`listRepoFiles`, the same selector as
 *     the trial copy and the scan manifest);
 *   - `stack`: detected from `package.json` / `pyproject.toml`;
 *   - `hintFiles`: per catalog entry, the files that match its
 *     `bindingSpec.hints` (first 80 lines each, at most 30 per entry);
 *   - `symbols`: the exported symbols of the project's graph store, when it
 *     exists (`graphDbPath`, never a graph inside the repo);
 *   - `docs`: excerpts of CLAUDE.md, AGENTS.md, ARCHITECTURE.md and
 *     `docs/00_reference/decisions/*.md`, for the project invariants.
 * Every text excerpt passes through `redactSecrets` before it enters the
 * profile, so no prompt carries a known secret. `hash` is sha256 over the
 * canonical JSON of everything else: the same repo gives the same hash.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";

import Database from "better-sqlite3";
import picomatch from "picomatch";

import { listRepoFiles } from "@/lib/audit/context-builder";
import { normalizePath } from "@/lib/audit/lineage/key";
import { redactSecrets } from "@/lib/audit/secret-redaction";
import { log } from "@/lib/logger";

import { resolveInsideReal, UnsafePathError } from "./trial-copy";

export type ProjectProfile = {
  selectorVersion: string;
  hash: string;
  files: string[];
  stack: string[];
  hintFiles: Record<string, Array<{ path: string; head: string }>>;
  symbols: Array<{ name: string; kind: string; path: string }>;
  docs: Record<string, string>;
};

/** Bump when anything below changes which files or text the profile holds. */
export const PROFILE_SELECTOR_VERSION = "profile-v2";
export const HINT_HEAD_LINES = 80;
export const HINT_MAX_FILES_PER_ENTRY = 30;
export const PROFILE_MAX_SYMBOLS = 2_000;
export const DOC_MAX_CHARS = 20_000;
/** Manifests and symbol searches need the whole file. Excerpts can use its first complete lines. */
const PROFILE_MAX_FILE_BYTES = 256 * 1024;

const ROOT_DOCS = ["CLAUDE.md", "AGENTS.md", "ARCHITECTURE.md"];
const DECISIONS_DOC_GLOB = "docs/00_reference/decisions/*.md";
const HINT_SEPARATOR = /\s+\|\s+/;
const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|py)$/;

type Bind = { kind: "glob" | "symbol"; hints: Record<string, string> };

export async function buildProjectProfile(
  repoPath: string,
  entries: Array<{ checkKey: string; bindingSpec: unknown }>,
  options: { graphDbPath: string | null }
): Promise<ProjectProfile> {
  const files = await listRepoFiles(repoPath);
  const reader = new RepoReader(repoPath, new Set(files));
  const stack = await detectStack(reader);

  const hintFiles: ProjectProfile["hintFiles"] = {};
  for (const entry of [...entries].sort((a, b) => compare(a.checkKey, b.checkKey))) {
    const matched = await selectHintFiles(readBinds(entry.bindingSpec), stack, files, reader);
    const hints: ProjectProfile["hintFiles"][string] = [];
    for (const path of matched) {
      const prefix = await reader.readPrefix(path);
      if (prefix === null) continue;
      hints.push({ path, head: prefix.split(/\r?\n/).slice(0, HINT_HEAD_LINES).join("\n") });
      if (hints.length === HINT_MAX_FILES_PER_ENTRY) break;
    }
    hintFiles[entry.checkKey] = hints;
  }

  const docs: Record<string, string> = {};
  const isDecision = picomatch(DECISIONS_DOC_GLOB);
  for (const file of files.filter((f) => ROOT_DOCS.includes(f) || isDecision(f))) {
    const text = await reader.readPrefix(file);
    if (text !== null) docs[file] = text.slice(0, DOC_MAX_CHARS);
  }

  const body = {
    selectorVersion: PROFILE_SELECTOR_VERSION,
    files,
    stack,
    hintFiles,
    symbols: await readExportedSymbols(options.graphDbPath),
    docs,
  };
  return { ...body, hash: sha256(canonicalJson(body)) };
}

/** Binds of a catalog `bindingSpec`; anything that is not one is ignored. */
export function readBinds(bindingSpec: unknown): Bind[] {
  if (!isRecord(bindingSpec) || !Array.isArray(bindingSpec.binds)) return [];
  const binds: Bind[] = [];
  for (const bind of bindingSpec.binds) {
    if (!isRecord(bind) || (bind.kind !== "glob" && bind.kind !== "symbol") || !isRecord(bind.hints)) continue;
    const hints: Record<string, string> = {};
    for (const [stack, hint] of Object.entries(bind.hints)) {
      if (typeof hint === "string" && hint.trim()) hints[stack] = hint.trim();
    }
    binds.push({ kind: bind.kind, hints });
  }
  return binds;
}

/**
 * The hints that apply to the detected stack. When the project's stack matches
 * none of the hint keys (no manifest, or an unlisted framework), every hint
 * applies: better to over-select than to hide the project's real elements.
 */
export function applicableHints(bind: Bind, stack: string[]): string[] {
  const keys = Object.keys(bind.hints).sort();
  const matching = keys.filter((key) => stack.includes(key));
  return (matching.length > 0 ? matching : keys).flatMap((key) =>
    bind.hints[key].split(HINT_SEPARATOR).map((hint) => hint.trim()).filter(Boolean)
  );
}

/** The glob patterns of an entry's `glob` binds, for the detected stack. */
export function hintGlobs(bindingSpec: unknown, stack: string[]): string[] {
  return unique(
    readBinds(bindingSpec)
      .filter((bind) => bind.kind === "glob")
      .flatMap((bind) => applicableHints(bind, stack))
  );
}

async function selectHintFiles(
  binds: Bind[],
  stack: string[],
  files: string[],
  reader: RepoReader
): Promise<string[]> {
  const selected = new Set<string>();
  for (const bind of binds) {
    const hints = applicableHints(bind, stack);
    if (bind.kind === "glob") {
      const matchers = hints.map((hint) => picomatch(normalizePath(hint), { dot: true }));
      for (const file of files) {
        if (reader.eligible(file) && matchers.some((isMatch) => isMatch(file))) selected.add(file);
      }
    } else {
      // A symbol hint is a call or decorator name: the files that mention it.
      for (const file of files.filter((f) => SOURCE_EXTENSIONS.test(f))) {
        const text = await reader.read(file, PROFILE_MAX_FILE_BYTES);
        if (text !== null && hints.some((hint) => text.includes(hint))) selected.add(file);
      }
    }
  }
  return [...selected].sort(compare);
}

async function detectStack(reader: RepoReader): Promise<string[]> {
  const stack = new Set<string>();
  const pkg = await reader.read("package.json", PROFILE_MAX_FILE_BYTES);
  if (pkg !== null) {
    stack.add("node");
    const deps = dependencyNames(pkg);
    if (deps.has("next")) stack.add("nextjs");
    if (deps.has("fastify")) stack.add("fastify");
    if (deps.has("express")) stack.add("express");
    if (deps.has("typescript")) stack.add("typescript");
  }
  if ((await reader.read("pyproject.toml", PROFILE_MAX_FILE_BYTES)) !== null) stack.add("python");
  return [...stack].sort(compare);
}

function dependencyNames(packageJson: string): Set<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJson);
  } catch (error) {
    // A broken package.json says nothing about the framework: the node stack stays, no framework.
    log.warn("[Checklist] package.json is not valid JSON; no framework detected", {
      error: error instanceof Error ? error.message : String(error),
    });
    return new Set();
  }
  const names = new Set<string>();
  if (!isRecord(parsed)) return names;
  for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
    const deps = parsed[key];
    if (isRecord(deps)) for (const name of Object.keys(deps)) names.add(name);
  }
  return names;
}

async function readExportedSymbols(dbPath: string | null): Promise<ProjectProfile["symbols"]> {
  // No store, or no graph in it (never indexed): the profile goes without symbols.
  if (dbPath === null || !(await isFile(dbPath))) return [];
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db
      .prepare<[number], { name: string; kind: string; path: string }>(
        `SELECT s.name AS name, s.kind AS kind, f.path AS path
           FROM symbols s
           JOIN files f ON f.id = s.file_id
          WHERE s.exported = 1
          ORDER BY f.path, s.start_line, s.name
          LIMIT ?`
      )
      .all(PROFILE_MAX_SYMBOLS)
      .map((row) => ({ name: row.name, kind: row.kind, path: normalizePath(row.path) }));
  } finally {
    db.close();
  }
}

/** Only walker files. Keep raw whole-file reads separate from redacted excerpts. */
class RepoReader {
  private readonly cache = new Map<string, Promise<string | null>>();

  constructor(
    private readonly root: string,
    private readonly known: Set<string>
  ) {}

  read(file: string, maxBytes: number): Promise<string | null> {
    return this.cachedRead(file, maxBytes, "whole");
  }

  readPrefix(file: string): Promise<string | null> {
    return this.cachedRead(file, PROFILE_MAX_FILE_BYTES, "prefix");
  }

  eligible(file: string): boolean {
    return this.known.has(file) && normalizePath(file) === file;
  }

  private cachedRead(file: string, maxBytes: number, mode: "whole" | "prefix"): Promise<string | null> {
    if (!this.eligible(file)) return Promise.resolve(null);
    const key = `${file}\0${maxBytes}\0${mode}`;
    let cached = this.cache.get(key);
    if (!cached) {
      cached = this.readBounded(file, maxBytes, mode);
      this.cache.set(key, cached);
    }
    return cached;
  }

  private async readBounded(file: string, maxBytes: number, mode: "whole" | "prefix"): Promise<string | null> {
    const target = await this.resolve(file);
    if (target === null) return null;
    const handle = await fs.open(target, "r");
    try {
      const { size, mtimeMs, ctimeMs } = await handle.stat();
      if (mode === "whole" && size > maxBytes) {
        if (file === "package.json" || file === "pyproject.toml") {
          log.info("[Checklist] Skipping oversized manifest", { file, size, maxBytes });
        }
        return null;
      }

      const bytes = Buffer.alloc(Math.min(size, maxBytes));
      let filled = 0;
      while (filled < bytes.length) {
        const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      // A growing file can turn what looked like EOF into the middle of a
      // credential. Check the same descriptor before releasing any excerpt.
      const after = await handle.stat();
      if (after.size !== size || after.mtimeMs !== mtimeMs || after.ctimeMs !== ctimeMs) return null;
      if (mode === "whole") return filled === size ? bytes.toString("utf8", 0, filled) : null;

      // A byte cut can split a secret or a UTF-8 character. Keep an unterminated line only at EOF.
      const end = filled < size ? bytes.subarray(0, filled).lastIndexOf("\n") + 1 : filled;
      return redact(bytes.toString("utf8", 0, end));
    } finally {
      await handle.close();
    }
  }

  /** The real path of a walker file; `null` when it now resolves outside the repo. */
  private async resolve(file: string): Promise<string | null> {
    try {
      return await resolveInsideReal(this.root, file);
    } catch (error) {
      if (!(error instanceof UnsafePathError)) throw error;
      // A walker file replaced by a symlink out of the repo reads as missing.
      log.warn("[Checklist] profile file resolves outside the repo; skipped", { file });
      return null;
    }
  }
}

/** JSON with object keys sorted at every level: equal data, equal string. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort(compare)
        .map((key) => [key, sortKeys(value[key])])
    );
  }
  return value;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch (error) {
    if (isErrnoCode(error, "ENOENT", "ENOTDIR")) return false;
    throw error;
  }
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

function redact(text: string): string {
  return redactSecrets(text).value ?? "";
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

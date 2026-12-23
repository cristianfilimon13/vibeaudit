import { promises as fs } from "node:fs";
import path from "node:path";

import type { Database as DatabaseType } from "better-sqlite3";

import { isInsideRepoRoot } from "@/lib/audit/tools/path-guard";
import { log } from "@/lib/logger";

const IGNORED_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".woff", ".woff2",
  ".ttf", ".eot", ".mp3", ".mp4", ".webm", ".zip", ".tar", ".gz",
  ".lock", ".map",
]);

const IGNORED_DIRS = new Set([
  "node_modules", ".next", ".git", "dist", "build", "coverage",
  ".husky", "public", ".code-review-graph",
]);

const SCANNABLE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".pyi",
  ".go", ".rs", ".java", ".kt", ".swift",
  ".rb", ".php", ".cs",
  ".vue", ".svelte",
  ".md", ".mdx",
]);

const NOTE_KINDS = ["NOTE", "HACK", "WHY", "TODO", "FIXME"] as const;
type NoteKind =
  | (typeof NOTE_KINDS)[number]
  | "JSDOC_DEPRECATED"
  | "JSDOC_TODO"
  | "JSDOC_HACK";

const NOTE_PATTERN = new RegExp(
  `\\b(${NOTE_KINDS.join("|")})\\b[\\s:]+(.{0,200})`,
  "i"
);

const JSDOC_TAG_PATTERN = /@(deprecated|todo|hack)\b\s*(.{0,200})?/i;

interface WhyNote {
  filePath: string;
  line: number;
  kind: NoteKind;
  text: string;
}

export interface WhyNotesResult {
  count: number;
  filesScanned: number;
}

export interface IndexWhyNotesOptions {
  signal?: AbortSignal;
  maxFileBytes?: number;
}

export async function indexWhyNotes(
  repoPath: string,
  db: DatabaseType,
  options: IndexWhyNotesOptions = {}
): Promise<WhyNotesResult> {
  const maxFileBytes = options.maxFileBytes ?? 500_000;

  const { signal } = options;
  signal?.throwIfAborted();
  const files = await listScannableFiles(repoPath, signal);

  const notes: WhyNote[] = [];
  let filesScanned = 0;

  for (const relPath of files) {
    signal?.throwIfAborted();
    const full = path.join(repoPath, relPath);
    try {
      const stat = await fs.stat(full);
      if (stat.size > maxFileBytes) continue;
      const content = await fs.readFile(full, { encoding: "utf-8", signal });
      filesScanned += 1;
      extractFromFile(relPath, content, notes);
    } catch {
      signal?.throwIfAborted();
      continue;
    }
  }

  signal?.throwIfAborted();

  const getFileId = db.prepare<[string], { id: number }>(
    "SELECT id FROM files WHERE path = ?"
  );
  const insertFile = db.prepare(
    "INSERT INTO files (path, language, loc, is_test) VALUES (?, NULL, NULL, 0)"
  );
  const insertNote = db.prepare(
    "INSERT INTO why_notes (file_id, line, kind, text) VALUES (?, ?, ?, ?)"
  );

  let inserted = 0;

  const tx = db.transaction(() => {
    db.exec("DELETE FROM why_notes");
    for (const note of notes) {
      const existing = getFileId.get(note.filePath);
      const fileId =
        existing?.id ?? Number(insertFile.run(note.filePath).lastInsertRowid);
      insertNote.run(fileId, note.line, note.kind, note.text);
      inserted += 1;
    }
  });
  tx();

  log.info("[WhyNotes] indexed", {
    repoPath,
    filesScanned,
    notesInserted: inserted,
  });

  return { count: inserted, filesScanned };
}

function extractFromFile(
  filePath: string,
  content: string,
  out: WhyNote[]
): void {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!isLikelyCommentLine(line)) continue;

    const m = line.match(NOTE_PATTERN);
    if (m) {
      const rawKind = (m[1] ?? "").toUpperCase();
      const kind = (NOTE_KINDS as readonly string[]).includes(rawKind)
        ? (rawKind as NoteKind)
        : null;
      if (kind) {
        out.push({
          filePath,
          line: i + 1,
          kind,
          text: (m[2] ?? "").trim(),
        });
      }
    }

    const jsdoc = line.match(JSDOC_TAG_PATTERN);
    if (jsdoc) {
      const tag = (jsdoc[1] ?? "").toLowerCase();
      const text = (jsdoc[2] ?? "").trim();
      let kind: NoteKind | null = null;
      if (tag === "deprecated") kind = "JSDOC_DEPRECATED";
      else if (tag === "todo") kind = "JSDOC_TODO";
      else if (tag === "hack") kind = "JSDOC_HACK";
      if (kind) {
        out.push({ filePath, line: i + 1, kind, text });
      }
    }
  }
}

function isLikelyCommentLine(line: string): boolean {
  const trimmed = line.trimStart();
  // Match lines that BEGIN with a comment marker. Match an inline `// ...` /
  // `/* ... */` only when the marker is preceded by whitespace, to avoid
  // matching string literals like `"https://..."` or `"a/*b"`.
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("<!--") ||
    /\s\/\//.test(trimmed) ||
    /\s\/\*/.test(trimmed)
  );
}

async function listScannableFiles(repoPath: string, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  const resolvedRoot = await fs.realpath(repoPath);

  async function walk(dir: string): Promise<void> {
    signal?.throwIfAborted();
    let entries: { name: string; isFile: () => boolean; isDirectory: () => boolean }[] = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      signal?.throwIfAborted();
      return;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.name.startsWith(".")) continue;
      if (IGNORED_DIRS.has(entry.name)) continue;

      const full = path.join(dir, entry.name);
      try {
        const resolved = await fs.realpath(full);
        if (!isInsideRepoRoot(resolvedRoot, resolved)) continue;
      } catch {
        signal?.throwIfAborted();
        continue;
      }

      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (IGNORED_EXTENSIONS.has(ext)) continue;
        if (!SCANNABLE_EXTENSIONS.has(ext)) continue;
        out.push(path.relative(repoPath, full));
      }
    }
  }

  await walk(repoPath);
  return out.sort();
}

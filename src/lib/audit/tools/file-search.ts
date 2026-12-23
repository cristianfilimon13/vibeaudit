import { readdir } from "fs/promises";
import { join, relative } from "path";

const DEFAULT_IGNORES = new Set([
  ".git",
  ".next",
  "node_modules",
  "dist",
  "build",
  "coverage",
]);

export async function listFiles(rootPath: string): Promise<string[]> {
  const files: string[] = [];
  await walk(rootPath, rootPath, files);
  return files;
}

async function walk(rootPath: string, currentPath: string, files: string[]): Promise<void> {
  const entries = await readdir(currentPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (DEFAULT_IGNORES.has(entry.name)) continue;
    const fullPath = join(currentPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await walk(rootPath, fullPath, files);
      continue;
    }
    if (entry.isFile()) {
      files.push(relative(rootPath, fullPath).replaceAll("\\", "/"));
    }
  }
}

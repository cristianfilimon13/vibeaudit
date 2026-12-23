import * as fs from "node:fs/promises";

import { resolveContainedPath } from "@/lib/audit/tools/contained-path";

import type { RuleContext } from "../types";

export const MAX_FILE_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_CACHED_FILE_BYTES = 1024 * 1024;

function getCacheSizeBytes(cache: Map<string, string | null>): number {
  let total = 0;
  for (const value of cache.values()) {
    if (typeof value === "string") {
      total += Buffer.byteLength(value, "utf8");
    }
  }
  return total;
}

async function readSmallFile(filePath: string): Promise<string | null> {
  try {
    const content = await fs.readFile(filePath, "utf8");
    return Buffer.byteLength(content, "utf8") > MAX_CACHED_FILE_BYTES
      ? null
      : content;
  } catch {
    return null;
  }
}

/**
 * Reads a file that a finding cites. `filePath` is the path as the finding
 * gives it, relative to `ctx.repoPath` (a leading `/` stays relative). A path
 * that is missing or resolves outside the repository returns null without a
 * read. The cache keys on the real path, so two paths to one file share one
 * read.
 */
export async function readSmallFileCached(
  ctx: RuleContext,
  filePath: string
): Promise<string | null> {
  const resolved = await resolveContainedPath(ctx.repoPath, filePath);
  if (!resolved.ok) {
    return null;
  }
  const { realPath } = resolved;

  const cache = ctx.fileCache;
  if (!cache) {
    return readSmallFile(realPath);
  }

  if (cache.has(realPath)) {
    return cache.get(realPath) ?? null;
  }

  const content = await readSmallFile(realPath);
  const contentBytes =
    typeof content === "string" ? Buffer.byteLength(content, "utf8") : 0;
  const nextSize = getCacheSizeBytes(cache) + contentBytes;

  if (nextSize > MAX_FILE_CACHE_BYTES) {
    return content;
  }

  cache.set(realPath, content);
  return content;
}

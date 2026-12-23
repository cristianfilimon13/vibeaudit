import { lstat, readdir } from "fs/promises";
import { join } from "path";
import { assertPathInRepo, toRepoRelative } from "../path-guard";
import { capToolOutput } from "../types";
import type { ToolExecutionContext } from "../types";

interface LsInput {
  path?: unknown;
  ignore?: unknown;
}

export async function executeLS(
  input: unknown,
  context: ToolExecutionContext
): Promise<string> {
  const parsed = input as LsInput;
  const requestedPath =
    typeof parsed.path === "string" && parsed.path.trim() ? parsed.path : ".";
  const ignore = Array.isArray(parsed.ignore)
    ? new Set(parsed.ignore.filter((item): item is string => typeof item === "string"))
    : new Set<string>();
  const resolved = await assertPathInRepo(context.repoPath, requestedPath);
  const entries = await readdir(resolved, { withFileTypes: true });
  const lines = await Promise.all(
    entries
      .filter((entry) => !ignore.has(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 500)
      .map(async (entry) => {
        const fullPath = join(resolved, entry.name);
        const relativePath = toRepoRelative(context.repoPath, fullPath);
        // A link is named, never followed: its target can be outside the repository.
        if (entry.isSymbolicLink()) return `link ${relativePath}`;
        const details = await lstat(fullPath).catch(() => null);
        const suffix = entry.isDirectory() ? "/" : "";
        return `${entry.isDirectory() ? "dir " : "file"} ${relativePath}${suffix} ${
          details?.size ?? 0
        }B`;
      })
  );

  return capToolOutput(lines.join("\n") || "[Empty directory]");
}

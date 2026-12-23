import { execFile } from "child_process";
import { promisify } from "util";
import { assertPathInRepo } from "../path-guard";
import { capToolOutput } from "../types";
import type { ToolExecutionContext } from "../types";
import { validateEnv } from "@/lib/env";

const execFileAsync = promisify(execFile);

interface GlobInput {
  pattern?: unknown;
  path?: unknown;
}

export async function executeGlob(
  input: unknown,
  context: ToolExecutionContext
): Promise<string> {
  const parsed = input as GlobInput;
  if (typeof parsed.pattern !== "string" || !parsed.pattern.trim()) {
    throw new Error("Glob requires a non-empty pattern");
  }

  const searchPath =
    typeof parsed.path === "string" && parsed.path.trim() ? parsed.path : ".";
  const resolvedPath = await assertPathInRepo(context.repoPath, searchPath);
  const rgPath = validateEnv().RIPGREP_PATH;

  try {
    const { stdout, stderr } = await execFileAsync(
      rgPath,
      ["--files", "--glob", parsed.pattern, resolvedPath],
      {
        cwd: context.repoPath,
        maxBuffer: 2 * 1024 * 1024,
        timeout: 30_000,
      }
    );
    return capToolOutput(stdout || stderr || "[No files matched]");
  } catch (error) {
    const err = error as { code?: string | number; stdout?: string; stderr?: string; message?: string };
    if (err.code === 1) return "[No files matched]";
    // No JavaScript fallback: a backtracking pattern from the model would block the worker.
    if (err.code === "ENOENT") throw new Error("ripgrep is not installed");
    return capToolOutput(err.stdout || err.stderr || err.message || "Glob failed");
  }
}

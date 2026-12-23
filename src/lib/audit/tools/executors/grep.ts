import { execFile } from "child_process";
import { promisify } from "util";
import { assertPathInRepo } from "../path-guard";
import { capToolOutput } from "../types";
import type { ToolExecutionContext } from "../types";
import { validateEnv } from "@/lib/env";

const execFileAsync = promisify(execFile);

interface GrepInput {
  pattern?: unknown;
  path?: unknown;
  glob?: unknown;
  output_mode?: unknown;
}

export async function executeGrep(
  input: unknown,
  context: ToolExecutionContext
): Promise<string> {
  const parsed = input as GrepInput;
  if (typeof parsed.pattern !== "string" || !parsed.pattern.trim()) {
    throw new Error("Grep requires a non-empty pattern");
  }

  const searchPath =
    typeof parsed.path === "string" && parsed.path.trim() ? parsed.path : ".";
  const resolvedPath = await assertPathInRepo(context.repoPath, searchPath);
  const outputMode =
    parsed.output_mode === "files_with_matches" || parsed.output_mode === "count"
      ? parsed.output_mode
      : "content";

  const args = ["--color", "never", "--no-heading"];
  if (outputMode === "files_with_matches") args.push("--files-with-matches");
  if (outputMode === "count") args.push("--count");
  if (outputMode === "content") args.push("--line-number");
  if (typeof parsed.glob === "string" && parsed.glob.trim()) {
    args.push("--glob", parsed.glob);
  }
  // The pattern is model-controlled (a prompt-injected repo can steer it). Bind it
  // with -e and close the flag list with --, so a pattern like "--pre=<cmd>" stays a
  // search string instead of becoming a ripgrep flag that executes commands.
  args.push("-e", parsed.pattern, "--", resolvedPath);
  const rgPath = validateEnv().RIPGREP_PATH;

  try {
    const { stdout, stderr } = await execFileAsync(rgPath, args, {
      cwd: context.repoPath,
      maxBuffer: 2 * 1024 * 1024,
      timeout: 30_000,
    });
    return capToolOutput(stdout || stderr || "[No matches]");
  } catch (error) {
    const err = error as { code?: string | number; stdout?: string; stderr?: string; message?: string };
    if (err.code === 1) return "[No matches]";
    // No JavaScript fallback: a backtracking pattern from the model would block the worker.
    if (err.code === "ENOENT") throw new Error("ripgrep is not installed");
    return capToolOutput(err.stdout || err.stderr || err.message || "Grep failed");
  }
}

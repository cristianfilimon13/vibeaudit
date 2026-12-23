export type ToolName = "Read" | "Grep" | "Glob" | "LS" | "query_graph";

export interface ToolExecutionContext {
  repoPath: string;
  /** The project's graph store; `null` when the run has none. Never under `repoPath`. */
  graphDbPath: string | null;
}

export type ToolExecutor = (
  input: unknown,
  context: ToolExecutionContext
) => Promise<string>;

export const MAX_TOOL_OUTPUT_CHARS = 120_000;

export function capToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output;
  return `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n\n[Output truncated at ${MAX_TOOL_OUTPUT_CHARS} characters]`;
}

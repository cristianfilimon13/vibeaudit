import { z } from "zod";

import {
  GraphDbNotFoundError,
  queryGraphStore,
  type QueryGraphAction,
} from "@/lib/audit/graph/query";
import { capToolOutput } from "../types";
import type { ToolExecutionContext } from "../types";

const VALID_ACTIONS = [
  "callers_of",
  "callees_of",
  "untested_hotspots",
  "bridges",
  "co_change_partners",
  "find_by_name",
] as const;

const inputSchema = z.object({
  action: z.enum(VALID_ACTIONS),
  args: z
    .object({
      symbol: z.string().optional(),
      file: z.string().optional(),
      name_pattern: z.string().optional(),
      kind: z.enum(["function", "class", "method", "any"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .optional(),
});

const GRAPH_UNAVAILABLE_MESSAGE = "Graph index unavailable — fall back to Read/Grep";

export async function executeQueryGraph(
  input: unknown,
  context: ToolExecutionContext
): Promise<string> {
  const parsed = inputSchema.safeParse(input ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue && issue.path[0] === "action") {
      throw new Error(
        `query_graph: invalid 'action'. Valid actions: ${VALID_ACTIONS.join(", ")}`
      );
    }
    throw new Error(
      `query_graph: invalid input — ${issue?.message ?? "validation failed"}`
    );
  }

  const action = parsed.data.action satisfies QueryGraphAction;
  const args = parsed.data.args ?? {};

  if (context.graphDbPath === null) {
    throw new Error(GRAPH_UNAVAILABLE_MESSAGE);
  }

  try {
    const output = await queryGraphStore(context.graphDbPath, { action, args });
    return capToolOutput(formatOutput(action, output.rows, output.truncated));
  } catch (err) {
    if (err instanceof GraphDbNotFoundError) {
      throw new Error(GRAPH_UNAVAILABLE_MESSAGE);
    }
    throw err;
  }
}

function formatOutput(
  action: QueryGraphAction,
  rows: unknown[],
  truncated: boolean
): string {
  const lines: string[] = [];
  lines.push(`## query_graph(${action}) — ${rows.length} row(s)${truncated ? " (truncated)" : ""}`);

  if (rows.length === 0) {
    lines.push("_no results_");
    return lines.join("\n");
  }

  const headers = Object.keys(rows[0] as Record<string, unknown>);
  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`|${headers.map(() => "---").join("|")}|`);
  for (const row of rows) {
    const r = row as Record<string, unknown>;
    lines.push(
      `| ${headers.map((h) => formatCell(r[h])).join(" | ")} |`
    );
  }
  if (truncated) {
    lines.push("");
    lines.push("_more rows available — narrow the query (e.g., use 'file:name' for symbol or pass a larger 'limit')_");
  }
  return lines.join("\n");
}

function formatCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v).replace(/\|/g, "\\|");
}

import { auditToolDefinitions } from "./definitions";
import { executeGlob } from "./executors/glob";
import { executeGrep } from "./executors/grep";
import { executeLS } from "./executors/ls";
import { executeQueryGraph } from "./executors/query-graph";
import { executeRead } from "./executors/read";
import type { ToolExecutor, ToolName } from "./types";

export { auditToolDefinitions };
export type { ToolExecutionContext, ToolName } from "./types";

export const auditToolExecutors: Record<ToolName, ToolExecutor> = {
  Read: executeRead,
  Grep: executeGrep,
  Glob: executeGlob,
  LS: executeLS,
  query_graph: executeQueryGraph,
};

export function isAuditToolName(name: string): name is ToolName {
  return (
    name === "Read" ||
    name === "Grep" ||
    name === "Glob" ||
    name === "LS" ||
    name === "query_graph"
  );
}

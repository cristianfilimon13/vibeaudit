import type { Tool } from "@anthropic-ai/sdk/resources/messages/messages";

export const auditToolDefinitions: Tool[] = [
  {
    name: "Read",
    description:
      "Read contents of a file in the repository. Use offset and limit to inspect large files incrementally.",
    input_schema: {
      type: "object" as const,
      properties: {
        path: {
          type: "string",
          description: "Relative path from repository root.",
        },
        offset: {
          type: "integer",
          description: "Zero-based line offset to start reading.",
          default: 0,
        },
        limit: {
          type: "integer",
          description: "Maximum number of lines to read.",
          default: 2000,
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "Grep",
    description:
      "Search repository text using ripgrep. Returns file path, line number, and matching line.",
    input_schema: {
      type: "object" as const,
      properties: {
        pattern: {
          type: "string",
          description: "Ripgrep-compatible search pattern.",
        },
        path: {
          type: "string",
          description: "Relative file or directory path to search from.",
          default: ".",
        },
        glob: {
          type: "string",
          description: "Optional file glob filter, for example '*.ts' or 'src/**/*.tsx'.",
        },
        output_mode: {
          type: "string",
          enum: ["content", "files_with_matches", "count"],
          description: "Search output shape.",
          default: "content",
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "Glob",
    description:
      "List files matching a glob pattern inside the repository.",
    input_schema: {
      type: "object" as const,
      properties: {
        pattern: {
          type: "string",
          description: "Glob pattern, for example 'src/**/*.ts'.",
        },
        path: {
          type: "string",
          description: "Relative directory to search from.",
          default: ".",
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "LS",
    description:
      "List files and directories at a repository path.",
    input_schema: {
      type: "object" as const,
      properties: {
        path: {
          type: "string",
          description: "Relative directory path from repository root.",
          default: ".",
        },
        ignore: {
          type: "array",
          items: { type: "string" },
          description: "Optional exact entry names to omit from the listing.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "query_graph",
    description:
      "Query the pre-computed code structure graph for this repository. Cheap structural lookups (callers/callees, hubs, untested hotspots, co-change partners, find by name). Prefer this over Read/Grep when asking 'who depends on X' or 'what's central'.",
    input_schema: {
      type: "object" as const,
      properties: {
        action: {
          type: "string",
          enum: [
            "callers_of",
            "callees_of",
            "untested_hotspots",
            "bridges",
            "co_change_partners",
            "find_by_name",
          ],
          description: "Query to run against the graph.",
        },
        args: {
          type: "object",
          description: "Per-action arguments. `symbol` for callers_of/callees_of (use 'name' or 'file:name'); `file` for co_change_partners; `name_pattern` for find_by_name; optional `kind` and `limit`.",
          properties: {
            symbol: { type: "string" },
            file: { type: "string" },
            name_pattern: { type: "string" },
            kind: {
              type: "string",
              enum: ["function", "class", "method", "any"],
            },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
].map((tool, index, tools) =>
  index === tools.length - 1
    ? { ...tool, cache_control: { type: "ephemeral" as const } }
    : tool
) as Tool[];

import type { Tool } from "@anthropic-ai/sdk/resources/messages/messages";

export interface OpenAIFunctionTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Tool["input_schema"];
  };
}

export function toOpenAITools(
  tools: readonly Tool[]
): OpenAIFunctionTool[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    },
  }));
}

import { describe, expect, it } from "vitest";

import { toOpenAITools } from "@/lib/audit/openrouter-tools";
import { auditToolDefinitions } from "@/lib/audit/tools/definitions";

describe("toOpenAITools", () => {
  it("maps every audit tool to the OpenAI function-tool shape", () => {
    const mapped = toOpenAITools(auditToolDefinitions);

    expect(mapped).toHaveLength(5);
    expect(mapped.map((tool) => tool.function.name)).toEqual(
      auditToolDefinitions.map((tool) => tool.name)
    );

    for (const [index, tool] of mapped.entries()) {
      expect(tool.type).toBe("function");
      expect(tool.function.description).toBe(auditToolDefinitions[index]?.description);
      expect(tool.function.parameters).toEqual(auditToolDefinitions[index]?.input_schema);
    }
  });

  it("is pure and does not mutate the source array", () => {
    const before = structuredClone(auditToolDefinitions);

    const first = toOpenAITools(auditToolDefinitions);
    const second = toOpenAITools(auditToolDefinitions);

    expect(first).toEqual(second);
    expect(auditToolDefinitions).toEqual(before);
  });
});

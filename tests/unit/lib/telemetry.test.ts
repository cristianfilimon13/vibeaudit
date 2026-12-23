import { describe, expect, it } from "vitest";
import {
  serializeToolCallsForStorage,
  TelemetryAccumulator,
} from "@/lib/audit/telemetry";

describe("TelemetryAccumulator", () => {
  it("aggregates token usage and tool calls", () => {
    const telemetry = new TelemetryAccumulator();
    telemetry.recordUsage({
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 3,
    });
    telemetry.recordUsage({ input_tokens: 2, output_tokens: 1 });
    telemetry.recordToolCall({
      toolName: "Read",
      args: { path: "a.ts" },
      latencyMs: 12,
      success: true,
    });

    expect(telemetry.summary()).toMatchObject({
      inputTokens: 12,
      outputTokens: 6,
      cacheReadInputTokens: 20,
      cacheCreationInputTokens: 3,
      toolCalls: [{ toolName: "Read", success: true }],
    });
  });

  it("keeps compact telemetry below the storage cap", () => {
    const calls = [
      { toolName: "LS", args: { path: "." }, latencyMs: 3, success: true },
    ];

    expect(serializeToolCallsForStorage(calls)).toEqual(calls);
  });

  it("redacts every string field without losing non-secret compact telemetry", () => {
    const calls = [{
      toolName: "Read ghs_installation123",
      args: {
        cmd: "export API_KEY=sk-ant-private123",
        nested: ["ghp_private123", { path: "src/main.ts", count: 2, enabled: false }],
      },
      latencyMs: 12,
      success: false,
      errorMessage: "failed with ghp_failure123",
    }];

    expect(serializeToolCallsForStorage(calls)).toEqual([{
      toolName: "Read ghs_***REDACTED***",
      args: {
        cmd: "export API_KEY=***REDACTED***",
        nested: ["ghp_***REDACTED***", { path: "src/main.ts", count: 2, enabled: false }],
      },
      latencyMs: 12,
      success: false,
      errorMessage: "failed with ghp_***REDACTED***",
    }]);
    expect(calls[0].errorMessage).toBe("failed with ghp_failure123");
  });

  it("keeps telemetry that shrinks below the cap after redaction", () => {
    const calls = [{
      toolName: "Read",
      args: { value: `sk-${"A".repeat(1_000_000)}`, path: "src/main.ts" },
      latencyMs: 3,
      success: true,
    }];
    expect(Buffer.byteLength(JSON.stringify(calls), "utf8")).toBeGreaterThan(1_000_000);

    expect(serializeToolCallsForStorage(calls)).toEqual([{
      ...calls[0],
      args: { value: "sk-***REDACTED***", path: "src/main.ts" },
    }]);
  });

  it("summarizes telemetry that grows above the cap after redaction", () => {
    const calls = Array.from({ length: 120 }, () => ({
      toolName: "Read",
      args: { payload: "sk-a ".repeat(1_000) },
      latencyMs: 3,
      success: true,
    }));
    expect(Buffer.byteLength(JSON.stringify(calls), "utf8")).toBeLessThan(1_000_000);

    const stored = serializeToolCallsForStorage(calls);
    expect(stored).toMatchObject({ truncated: true, totalCalls: 120 });
    expect(JSON.stringify(stored)).not.toContain("sk-a");
    expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThanOrEqual(1_000_000);
  });

  it("bounds both multibyte samples and the tool index", () => {
    for (const toolName of ["Read", "文".repeat(350_000)]) {
      const stored = serializeToolCallsForStorage([
        { toolName, args: { value: "文".repeat(350_000) }, latencyMs: 1, success: false },
      ]);
      expect(stored).toMatchObject({ truncated: true, totalCalls: 1 });
      expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThanOrEqual(1_000_000);
    }
  });

  it("stores very deeply nested tool JSON without exhausting the call stack", () => {
    let args: unknown = "ghs_testMarker";
    for (let i = 0; i < 12_000; i++) args = [args];
    const stored = serializeToolCallsForStorage([
      { toolName: "Read", args, latencyMs: 1, success: true },
    ]);
    const json = JSON.stringify(stored);
    expect(json).toContain("Read");
    expect(json).not.toContain("testMarker");
  });

  it("redacts oversized summaries, including sampled calls and tool names", () => {
    const calls = Array.from({ length: 120 }, (_, index) => ({
      toolName: "Read ghs_installation123",
      args: { payload: "x".repeat(10_000), nested: ["sk-ant-private123"], index },
      latencyMs: index,
      success: index % 2 === 0,
      errorMessage: "failed with ghp_failure123",
    }));

    const stored = serializeToolCallsForStorage(calls);
    expect(stored).toMatchObject({
      truncated: true,
      totalCalls: 120,
      byTool: { "Read ghs_***REDACTED***": { count: 120, errors: 60, totalLatencyMs: 7140 } },
      first: expect.arrayContaining([expect.objectContaining({
        toolName: "Read ghs_***REDACTED***",
        args: { payload: "x".repeat(10_000), nested: ["sk-***REDACTED***"], index: 0 },
        errorMessage: "failed with ghp_***REDACTED***",
      })]),
      last: expect.arrayContaining([expect.objectContaining({
        args: expect.objectContaining({ index: 119 }),
        errorMessage: "failed with ghp_***REDACTED***",
      })]),
    });
    const json = JSON.stringify(stored);
    expect(json).not.toContain("installation123");
    expect(json).not.toContain("private123");
    expect(json).not.toContain("failure123");
  });

  it("preserves telemetry with JSON keys and tool names matching object properties", () => {
    const args = JSON.parse('{"__proto__":"ghp_private123","constructor":"keep"}');
    const calls = Array.from({ length: 120 }, (_, index) => ({
      toolName: index % 2 === 0 ? "__proto__" : "constructor",
      args: { ...args, payload: "x".repeat(10_000) },
      latencyMs: 2,
      success: true,
    }));

    const stored = serializeToolCallsForStorage(calls);
    expect(stored).toMatchObject({
      truncated: true,
      byTool: JSON.parse(
        '{"__proto__":{"count":60,"errors":0,"totalLatencyMs":120},"constructor":{"count":60,"errors":0,"totalLatencyMs":120}}'
      ),
      first: expect.arrayContaining([expect.objectContaining({
        args: expect.objectContaining(JSON.parse('{"__proto__":"ghp_***REDACTED***","constructor":"keep"}')),
      })]),
    });
    expect(JSON.stringify(stored)).not.toContain("private123");
  });

  it("summarizes first and last calls when telemetry exceeds the storage cap", () => {
    const calls = Array.from({ length: 120 }, (_, index) => ({
      toolName: index % 2 === 0 ? "Read" : "Grep",
      args: { payload: "x".repeat(10_000), index },
      latencyMs: index,
      success: index % 5 !== 0,
      errorMessage: index % 5 === 0 ? "boom" : undefined,
    }));

    const stored = serializeToolCallsForStorage(calls) as {
      truncated: boolean;
      totalCalls: number;
      first: unknown[];
      last: unknown[];
      byTool: Record<string, { count: number; errors: number }>;
    };

    expect(stored.truncated).toBe(true);
    expect(stored.totalCalls).toBe(120);
    expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThanOrEqual(1_000_000);
    expect(stored.first).toHaveLength(50);
    expect(stored.last).toHaveLength(50);
    expect(stored.byTool.Read.count).toBe(60);
  });
});

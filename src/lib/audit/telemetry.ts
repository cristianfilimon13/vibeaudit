import { Prisma } from "@/generated/prisma";
import { redactJsonDeep } from "./redact-json";

export interface ToolCallTelemetry {
  toolName: string;
  args: unknown;
  latencyMs: number;
  success: boolean;
  errorMessage?: string;
}

export interface UsageTelemetry {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

const MAX_JSON_BYTES = 1_000_000;

export class TelemetryAccumulator {
  private readonly toolCalls: ToolCallTelemetry[] = [];
  private usage: UsageTelemetry = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };

  recordUsage(usage: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  }): void {
    this.usage.inputTokens += usage.input_tokens ?? 0;
    this.usage.outputTokens += usage.output_tokens ?? 0;
    this.usage.cacheReadInputTokens += usage.cache_read_input_tokens ?? 0;
    this.usage.cacheCreationInputTokens += usage.cache_creation_input_tokens ?? 0;
  }

  recordToolCall(call: ToolCallTelemetry): void {
    this.toolCalls.push(call);
  }

  summary(): UsageTelemetry & { toolCalls: ToolCallTelemetry[] } {
    return {
      ...this.usage,
      toolCalls: [...this.toolCalls],
    };
  }
}

export function serializeToolCallsForStorage(
  toolCalls: ToolCallTelemetry[]
): Prisma.InputJsonValue {
  // Bound the depth before both the redactor and the downstream JSON encoders.
  const redactedCalls = redactJsonDeep(toolCalls, 64).value as ToolCallTelemetry[];
  const json = JSON.stringify(redactedCalls);
  if (Buffer.byteLength(json, "utf8") <= MAX_JSON_BYTES) {
    return redactedCalls as unknown as Prisma.InputJsonValue;
  }

  const byTool = new Map<string, { count: number; errors: number; totalLatencyMs: number }>();
  for (const call of redactedCalls) {
    const stats = byTool.get(call.toolName) ?? { count: 0, errors: 0, totalLatencyMs: 0 };
    stats.count += 1;
    stats.errors += call.success ? 0 : 1;
    stats.totalLatencyMs += call.latencyMs;
    byTool.set(call.toolName, stats);
  }

  const first: ToolCallTelemetry[] = [];
  const last: ToolCallTelemetry[] = [];
  const summary = {
    truncated: true,
    totalCalls: redactedCalls.length,
    byTool: Object.fromEntries(byTool),
    first,
    last,
  };
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  let remaining = MAX_JSON_BYTES - bytes(summary);
  // The index itself can exceed the budget with a single very large tool name.
  if (remaining < 0) {
    return { truncated: true, totalCalls: redactedCalls.length, byTool: {}, first: [], last: [] };
  }

  // Reserve room for compact samples before spending the rest on details.
  // Alternate ends to keep both the earliest and the latest calls intact.
  const samples = redactedCalls.slice(0, 50);
  const tail = redactedCalls.slice(Math.max(samples.length, redactedCalls.length - 50));
  const positions: { target: ToolCallTelemetry[]; index: number; call: ToolCallTelemetry }[] = [];
  function reserve(call: ToolCallTelemetry, target: ToolCallTelemetry[]) {
    const { toolName, latencyMs, success } = call;
    const compact = { toolName, latencyMs, success, args: null };
    const cost = bytes(compact) + (target.length ? 1 : 0);
    if (cost > remaining) return;
    remaining -= cost;
    positions.push({ target, index: target.push(compact) - 1, call });
  }
  for (let i = 0; i < samples.length; ++i) {
    reserve(samples[i], first);
    if (i < tail.length) reserve(tail[tail.length - 1 - i], last);
  }
  for (const { target, index, call } of positions) {
    const cost = bytes(call) - bytes(target[index]);
    if (cost <= remaining) {
      target[index] = call;
      remaining -= cost;
    }
  }
  last.reverse();
  return summary as unknown as Prisma.InputJsonValue;
}

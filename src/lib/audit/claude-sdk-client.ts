import type { TextBlockParam, Tool } from "@anthropic-ai/sdk/resources/messages/messages";

import { runSdkToolLoop, type SdkLoopResult } from "./sdk-loop";
import { log } from "@/lib/logger";

export type ClaudeSdkResponse = SdkLoopResult;

export async function sendPromptViaSdk(
  systemPrompt: string,
  userContent: string | TextBlockParam[],
  repoPath: string,
  options?: {
    timeoutPerTurnMs?: number;
    timeoutGlobalMs?: number;
    maxTurns?: number;
    apiKey?: string;
    keySource?: "managed" | "byok";
    model?: string;
    tools?: Tool[];
    signal?: AbortSignal;
    graphDbPath?: string | null;
  }
): Promise<ClaudeSdkResponse> {
  const startedAt = Date.now();
  const userLength =
    typeof userContent === "string"
      ? userContent.length
      : userContent.reduce((acc, b) => acc + (b.text?.length ?? 0), 0);
  log.apiCall("Claude SDK", "tool-use loop started", {
    systemLength: systemPrompt.length,
    userLength,
    keySource: options?.keySource ?? "managed",
    model: options?.model,
    maxTurns: options?.maxTurns,
  });

  try {
    const response = await runSdkToolLoop(systemPrompt, userContent, {
      repoPath,
      ...options,
    });
    log.apiCall("Claude SDK", "tool-use loop completed", {
      tokensUsed: response.tokensUsed,
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      cacheReadInputTokens: response.cacheReadInputTokens,
      cacheCreationInputTokens: response.cacheCreationInputTokens,
      turnCount: response.turnCount,
      toolCalls: response.toolCalls.length,
      durationMs: Date.now() - startedAt,
      model: response.model,
    });
    return response;
  } catch (error) {
    log.apiError("Claude SDK", "tool-use loop", error);
    throw error;
  }
}

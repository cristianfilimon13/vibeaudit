/**
 * The judge session.
 *
 * One session per run. For each element of a PARTIAL / JUDGED item it asks
 * the LLM (through `sendQualityPrompt`, the reviewer's routing) the narrow
 * question, reading the durable `JudgedAnswer` cache first. CRITICAL and HIGH
 * items get two votes (`judge`, `adversarial`): FAIL only when both say FAIL,
 * PASS only when both say PASS, anything else is JUDGE_DISAGREEMENT. Past the
 * soft budget no more calls are made and an element without a cached answer is
 * CANNOT_EVALUATE / BUDGET_EXCEEDED — never PASS.
 */
import { Prisma, type CheckCannotEvaluateReason, type FindingSeverity } from "@/generated/prisma";
import type { AuditEngine } from "@/lib/audit/backend";
import { isAnthropicKeyEngine, isCliEngine } from "@/lib/audit/engine-helpers";
import { getQualityModel } from "@/lib/audit/models";
import { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { ReviewerBudget } from "@/lib/audit/refinement/reviewer/budget";
import type { ReviewerKeyConfig } from "@/lib/audit/refinement/reviewer/client";
import { redactSecrets } from "@/lib/audit/secret-redaction";
import type { JudgeAnswer, JudgeObservation } from "@/lib/checklist/types";
import { log } from "@/lib/logger";
import { estimateCost } from "@/lib/usage/pricing";

import {
  computeJudgeCacheKey,
  normalizeJudgeAnswer,
  readJudgedAnswer,
  redactJudgeAnswer,
  writeJudgedAnswer,
} from "./cache";
import { compareElementKeys, JUDGE_ELEMENT_CAP, type JudgeElement } from "./elements";
import {
  buildJudgeSystemPrompt,
  buildJudgeUserPrompt,
  hashJudgeElementHeader,
  renderJudgeElementHeader,
  type JudgeVoteKind,
} from "./prompts";

export type { JudgeElement } from "./elements";

export const JUDGE_API_TIMEOUT_MS = 30_000;
export const JUDGE_CLI_TIMEOUT_MS = 180_000;
/** Pre-flight output estimate per call, for the budget claim. */
const ESTIMATED_OUTPUT_TOKENS = 400;

export type JudgeContext = {
  projectId: string;
  engine: AuditEngine;
  model?: string;
  repoPath: string;
  keyConfig?: ReviewerKeyConfig;
  budgetUsd: number;
  cacheDisabled: boolean;
};

export type JudgeItemInput = {
  checkKey: string;
  itemContentHash: string;
  severity: FindingSeverity;
  criterion: string;
  question: string;
  elements: JudgeElement[];
};

export type JudgeElementVerdict = {
  elementKey: string;
  status: "PASS" | "FAIL" | "CANNOT_EVALUATE";
  reason: CheckCannotEvaluateReason | null;
  answers: JudgeAnswer[];
  verified: boolean;
};

export type JudgeItemResult = {
  elements: JudgeElementVerdict[];
  observations: JudgeObservation[];
  elementCapHit: boolean;
};

export type JudgeSession = {
  judgeItem(input: JudgeItemInput): Promise<JudgeItemResult>;
  stats(): { calls: number; cacheHits: number; costUsd: number; budgetExceeded: boolean };
};

type VoteOutcome =
  | { kind: "answer"; answer: JudgeAnswer }
  | { kind: "failed"; reason: "JUDGE_ERROR" | "JUDGE_UNPARSEABLE" | "BUDGET_EXCEEDED" };

/** Severities that get two votes. */
export function needsDoubleVote(severity: FindingSeverity): boolean {
  return severity === "CRITICAL" || severity === "HIGH";
}

/**
 * The model part of the cache key: `getQualityModel()` on the Anthropic API
 * engines, `"<engine>:<model>"` elsewhere (CLI, OpenRouter), so answers from
 * different engines never share a key.
 */
export function judgeModelKey(engine: AuditEngine, model?: string): string {
  if (isAnthropicKeyEngine(engine)) return getQualityModel();
  return `${engine}:${model?.trim() || "default"}`;
}

// Sonnet wraps JSON in ```json fences despite instructions, and CLI engines add
// prose around it: strip fences, then fall back to the outermost { ... }.
function extractJsonObject(content: string): string {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  const unfenced = fenced ? fenced[1].trim() : trimmed;
  if (unfenced.startsWith("{")) return unfenced;
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  return start !== -1 && end > start ? unfenced.slice(start, end + 1) : unfenced;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Parses the LLM response into a `JudgeAnswer`, or null (JUDGE_UNPARSEABLE):
 * invalid JSON, an unknown verdict, or a citation that is not a substring of
 * the element content. PASS and FAIL need a non-empty citation.
 */
export function parseJudgeResponse(content: string, elementContent: string): JudgeAnswer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObject(content));
  } catch {
    // Invalid JSON is an expected LLM outcome, reported as JUDGE_UNPARSEABLE by the caller.
    return null;
  }
  const answer = normalizeJudgeAnswer(parsed);
  if (!answer) return null;

  if (answer.verdict !== "CANNOT_EVALUATE" && !answer.citation) return null;
  if (
    answer.citation &&
    !normalizeWhitespace(elementContent).includes(normalizeWhitespace(answer.citation))
  ) {
    return null;
  }
  return answer;
}

/** Check both coordinates against this vote's slice before combining answers. */
function validateLocations(answer: JudgeAnswer, element: JudgeElement, source: "model" | "cache"): JudgeAnswer {
  // Cached paths were already masked. A fresh path must match before masking.
  const expectedPath = source === "cache" ? redactSecrets(element.filePath).value : element.filePath;
  return {
    ...answer,
    observations: answer.observations.map(({ filePath, lineNumber, ...observation }) => {
      if (filePath === expectedPath && lineNumber !== undefined &&
          lineNumber >= element.startLine && lineNumber <= element.endLine) {
        return { ...observation, filePath, lineNumber };
      }
      return observation;
    }),
  };
}

function observationKey(o: JudgeObservation): string {
  return JSON.stringify([o.title, o.description, o.filePath ?? null, o.lineNumber ?? null]);
}

export function createJudgeSession(ctx: JudgeContext): JudgeSession {
  const budget = new ReviewerBudget(ctx.budgetUsd);
  const modelKey = judgeModelKey(ctx.engine, ctx.model);
  // Like the refinement reviewer: the budget caps PLATFORM spend. CLI engines
  // (user subscription) and BYOK (user key) cost the platform nothing.
  const managedSpend = !isCliEngine(ctx.engine) && ctx.keyConfig?.keySource !== "byok";

  let calls = 0;
  let cacheHits = 0;
  let costUsd = new Prisma.Decimal(0);
  let budgetExceeded = false;

  async function castVote(
    item: JudgeItemInput,
    element: JudgeElement,
    voteKind: JudgeVoteKind,
  ): Promise<VoteOutcome> {
    const header = {
      checkKey: item.checkKey,
      criterion: item.criterion,
      filePath: element.filePath,
      lineNumber: element.lineNumber,
      startLine: element.startLine,
    };
    const cacheKey = computeJudgeCacheKey({
      projectId: ctx.projectId,
      headerHash: hashJudgeElementHeader(renderJudgeElementHeader(header)),
      elementContentHash: element.contentHash,
      itemContentHash: item.itemContentHash,
      model: modelKey,
      voteKind,
    });

    if (!ctx.cacheDisabled) {
      const cached = await readJudgedAnswer(cacheKey);
      if (cached) {
        cacheHits += 1;
        return { kind: "answer", answer: validateLocations(cached, element, "cache") };
      }
    }

    if (budgetExceeded) return { kind: "failed", reason: "BUDGET_EXCEEDED" };

    const systemPrompt = buildJudgeSystemPrompt(voteKind);
    const userPrompt = buildJudgeUserPrompt({
      ...header,
      question: item.question,
      content: element.content,
      contentHash: element.contentHash,
    });

    const qualityModel = getQualityModel();
    const estimated = managedSpend
      ? estimateCost(
          qualityModel,
          Math.ceil((systemPrompt.length + userPrompt.length) / 4),
          ESTIMATED_OUTPUT_TOKENS,
        )
      : new Prisma.Decimal(0);
    if (!budget.claim(estimated)) {
      budgetExceeded = true;
      log.warn("[ChecklistJudge] budget exhausted; remaining elements are CANNOT_EVALUATE", {
        checkKey: item.checkKey,
        spent: budget.total().toString(),
        limit: budget.limitUsd().toString(),
      });
      return { kind: "failed", reason: "BUDGET_EXCEEDED" };
    }

    calls += 1;
    let content: string;
    let callCost = new Prisma.Decimal(0);
    try {
      const { response, viaCli } = await sendQualityPrompt(systemPrompt, userPrompt, {
        apiModel: qualityModel,
        model: ctx.model,
        repoPath: ctx.repoPath,
        engine: ctx.engine,
        apiTimeoutMs: JUDGE_API_TIMEOUT_MS,
        cliTimeoutMs: JUDGE_CLI_TIMEOUT_MS,
        // The content in the prompt is the only evidence: no filesystem tools.
        cliTools: [],
        keySource: ctx.keyConfig?.keySource,
        apiKey: ctx.keyConfig?.apiKey,
      });
      content = response.content;
      if (!viaCli && managedSpend) {
        callCost = estimateCost(
          response.model || qualityModel,
          response.inputTokens ?? 0,
          response.outputTokens ?? 0,
        );
      }
    } catch (error) {
      log.warn("[ChecklistJudge] judge call failed", {
        checkKey: item.checkKey,
        elementKey: element.elementKey,
        voteKind,
        error: error instanceof Error ? error.message : String(error),
      });
      return { kind: "failed", reason: "JUDGE_ERROR" };
    }
    costUsd = costUsd.plus(callCost);

    const parsed = parseJudgeResponse(content, element.content);
    if (!parsed) {
      log.warn("[ChecklistJudge] judge answer unparseable or citation not in content", {
        checkKey: item.checkKey,
        elementKey: element.elementKey,
        voteKind,
      });
      return { kind: "failed", reason: "JUDGE_UNPARSEABLE" };
    }

    const answer = redactJudgeAnswer(validateLocations(parsed, element, "model"));
    if (!ctx.cacheDisabled) {
      await writeJudgedAnswer({
        cacheKey,
        checkKey: item.checkKey,
        model: modelKey,
        answer,
        costUsd: callCost,
      });
    }
    return { kind: "answer", answer };
  }

  function cannotEvaluate(
    elementKey: string,
    reason: CheckCannotEvaluateReason,
    answers: JudgeAnswer[],
  ): JudgeElementVerdict {
    return { elementKey, status: "CANNOT_EVALUATE", reason, answers, verified: false };
  }

  async function judgeElement(item: JudgeItemInput, element: JudgeElement): Promise<JudgeElementVerdict> {
    if (!element.content) return cannotEvaluate(element.elementKey, "FILE_SKIPPED", []);

    const first = await castVote(item, element, "judge");
    if (first.kind === "failed") return cannotEvaluate(element.elementKey, first.reason, []);

    if (!needsDoubleVote(item.severity)) {
      const { verdict } = first.answer;
      // The judge itself said the content is not enough: no usable verdict.
      if (verdict === "CANNOT_EVALUATE") {
        return cannotEvaluate(element.elementKey, "JUDGE_UNPARSEABLE", [first.answer]);
      }
      return {
        elementKey: element.elementKey,
        status: verdict,
        reason: null,
        answers: [first.answer],
        verified: false,
      };
    }

    const second = await castVote(item, element, "adversarial");
    if (second.kind === "failed") {
      return cannotEvaluate(element.elementKey, second.reason, [first.answer]);
    }

    const answers = [first.answer, second.answer];
    const a = first.answer.verdict;
    const b = second.answer.verdict;
    if (a === "FAIL" && b === "FAIL") {
      return { elementKey: element.elementKey, status: "FAIL", reason: null, answers, verified: true };
    }
    if (a === "PASS" && b === "PASS") {
      return { elementKey: element.elementKey, status: "PASS", reason: null, answers, verified: false };
    }
    return cannotEvaluate(element.elementKey, "JUDGE_DISAGREEMENT", answers);
  }

  return {
    async judgeItem(input) {
      const sorted = [...input.elements].sort(compareElementKeys);
      const kept = sorted.slice(0, JUDGE_ELEMENT_CAP);

      const verdicts: JudgeElementVerdict[] = [];
      const observations = new Map<string, JudgeObservation>();
      for (const element of kept) {
        const verdict = await judgeElement(input, element);
        verdicts.push(verdict);
        for (const answer of verdict.answers) {
          for (const observation of answer.observations) {
            observations.set(observationKey(observation), observation);
          }
        }
      }

      return {
        elements: verdicts,
        observations: [...observations.values()],
        elementCapHit: sorted.length > JUDGE_ELEMENT_CAP,
      };
    },
    stats() {
      return {
        calls,
        cacheHits,
        costUsd: Number(costUsd.toString()),
        budgetExceeded,
      };
    },
  };
}

/**
 * The durable judge cache (model `JudgedAnswer`).
 *
 * `cacheKey = sha256(projectId | headerHash | elementContentHash |
 * itemContentHash | model | JUDGE_PROMPT_VERSION | voteKind)`.
 * Postgres, no TTL: a monthly run on
 * unchanged code reuses the answer instead of paying for it and risking a
 * different verdict. Only the hash of the input is stored, never the input.
 * Every answer passes through `redactSecrets` before the write.
 */
import { createHash } from "node:crypto";

import { FindingSeverity, Prisma } from "@/generated/prisma";
import { redactSecrets } from "@/lib/audit/secret-redaction";
import type { JudgeAnswer, JudgeObservation } from "@/lib/checklist/types";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import { JUDGE_PROMPT_VERSION, type JudgeVoteKind } from "./prompts";

export const JUDGE_MAX_OBSERVATIONS = 10;

const VERDICTS: ReadonlySet<string> = new Set(["PASS", "FAIL", "CANNOT_EVALUATE"]);
const SEVERITIES: ReadonlySet<string> = new Set(Object.values(FindingSeverity));

export function computeJudgeCacheKey(input: {
  projectId: string;
  headerHash: string;
  elementContentHash: string;
  itemContentHash: string;
  model: string;
  voteKind: JudgeVoteKind;
}): string {
  return createHash("sha256")
    .update(
      [
        input.projectId,
        input.headerHash,
        input.elementContentHash,
        input.itemContentHash,
        input.model,
        JUDGE_PROMPT_VERSION,
        input.voteKind,
      ].join("|"),
    )
    .digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeObservation(value: unknown): JudgeObservation | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  if (!title || !description) return null;

  const observation: JudgeObservation = { title, description };
  if (typeof raw.filePath === "string" && raw.filePath.trim()) {
    observation.filePath = raw.filePath;
  }
  if (typeof raw.lineNumber === "number" && Number.isInteger(raw.lineNumber) && raw.lineNumber > 0) {
    observation.lineNumber = raw.lineNumber;
  }
  if (typeof raw.severityHint === "string" && SEVERITIES.has(raw.severityHint.toUpperCase())) {
    observation.severityHint = raw.severityHint.toUpperCase() as FindingSeverity;
  }
  return observation;
}

/**
 * Narrows an unknown value (an LLM JSON response or a stored row) to a
 * `JudgeAnswer`. Returns null when the verdict is missing or unknown.
 * Invalid observations are dropped, and at most 10 are kept.
 */
export function normalizeJudgeAnswer(value: unknown): JudgeAnswer | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const verdict = typeof raw.verdict === "string" ? raw.verdict.trim().toUpperCase() : "";
  if (!VERDICTS.has(verdict)) return null;

  const observations = Array.isArray(raw.observations)
    ? raw.observations
        .map(normalizeObservation)
        .filter((o): o is JudgeObservation => o !== null)
        .slice(0, JUDGE_MAX_OBSERVATIONS)
    : [];

  return {
    verdict: verdict as JudgeAnswer["verdict"],
    reason: typeof raw.reason === "string" ? raw.reason.trim() : "",
    citation: typeof raw.citation === "string" ? raw.citation.trim() : "",
    observations,
  };
}

function redactText(text: string): string {
  return redactSecrets(text).value ?? "";
}

/** Every free-text field of the answer, through `redactSecrets`. */
export function redactJudgeAnswer(answer: JudgeAnswer): JudgeAnswer {
  return {
    verdict: answer.verdict,
    reason: redactText(answer.reason),
    citation: redactText(answer.citation),
    observations: answer.observations.map((o) => ({
      ...o,
      title: redactText(o.title),
      description: redactText(o.description),
      ...(o.filePath !== undefined ? { filePath: redactText(o.filePath) } : {}),
    })),
  };
}

function toJson(answer: JudgeAnswer): Prisma.InputJsonObject {
  return {
    verdict: answer.verdict,
    reason: answer.reason,
    citation: answer.citation,
    observations: answer.observations.map((o) => ({
      title: o.title,
      description: o.description,
      filePath: o.filePath ?? null,
      lineNumber: o.lineNumber ?? null,
      ...(o.severityHint !== undefined ? { severityHint: o.severityHint } : {}),
    })),
  };
}

/**
 * Cache read. On a hit, bumps `useCount` and `lastUsedAt`. A row that no
 * longer narrows to a `JudgeAnswer` counts as a miss and is logged.
 */
export async function readJudgedAnswer(cacheKey: string): Promise<JudgeAnswer | null> {
  const row = await prisma.judgedAnswer.findUnique({
    where: { cacheKey },
    select: { id: true, answer: true },
  });
  if (!row) return null;

  const answer = normalizeJudgeAnswer(row.answer);
  if (!answer) {
    log.warn("[ChecklistJudge] cached answer has an unexpected shape; treating as a miss", {
      cacheKey,
    });
    return null;
  }

  await prisma.judgedAnswer.update({
    where: { id: row.id },
    data: { useCount: { increment: 1 }, lastUsedAt: new Date() },
  });
  return answer;
}

/**
 * Cache write. The answer is redacted here, at the write boundary, whatever
 * the caller already did. A row written first by a concurrent session wins.
 */
export async function writeJudgedAnswer(input: {
  cacheKey: string;
  checkKey: string;
  model: string;
  answer: JudgeAnswer;
  costUsd: Prisma.Decimal | number;
}): Promise<void> {
  const answer = toJson(redactJudgeAnswer(input.answer));
  await prisma.judgedAnswer.upsert({
    where: { cacheKey: input.cacheKey },
    create: {
      cacheKey: input.cacheKey,
      checkKey: input.checkKey,
      model: input.model,
      judgePromptVersion: JUDGE_PROMPT_VERSION,
      answer,
      costUsd: new Prisma.Decimal(input.costUsd),
    },
    update: {},
  });
}

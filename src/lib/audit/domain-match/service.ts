import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Prisma, type DomainResultMatch } from "@/generated/prisma";
import { classifyAnthropicError, resolveClaudeKeyForRun } from "@/lib/audit/anthropic-key";
import { resolveAuditBackend } from "@/lib/audit/backend";
import { rethrowIfCanceled } from "@/lib/audit/cancellation";
import { isAnthropicKeyEngine, isPlatformBilledEngine, modelForDomain, type AuditEngine } from "@/lib/audit/engine-helpers";
import { publicFailureNote, publicFailureText } from "@/lib/audit/failure-text";
import { getQualityModel } from "@/lib/audit/models";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { computeOpenRouterCost } from "@/lib/audit/openrouter-pricing";
import { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { ReviewerBudget } from "@/lib/audit/refinement/reviewer/budget";
import { resolveUsageCostOverride } from "@/lib/audit/refinement/reviewer/client";
import { redactSecrets } from "@/lib/audit/secret-redaction";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { estimateCost } from "@/lib/usage/pricing";
import { recordUsage } from "@/lib/usage/record";
import { isGradedResult, isMatchableResult, visibleFindingsOfResultWhere } from "./history";
import { computeDomainMatchInputsHash, DOMAIN_MATCH_MAX_FINDINGS_PER_SIDE, toDomainMatchInput } from "./inputs";
import { moveTriageMarks } from "./move-marks";
import { parseDomainMatchResponse, parseStoredDomainMatchPairs } from "./parse";
import { buildDomainMatchPrompt, DOMAIN_MATCH_PROMPT_VERSION } from "./prompt";
import {
  DOMAIN_MATCH_ERROR_CODES,
  type DomainMatchInputFinding,
  type DomainMatchOutcome,
  type DomainMatchPair,
  type MatchFailure,
  type RunDomainMatchParams,
} from "./types";

const MATCH_PUBLISH_TIMEOUT_MS = 60_000;
const INPUTS_CHANGED_MESSAGE = publicFailureNote("The finding inputs changed while the match was running.");
const resultSelect = {
  id: true, auditPromptId: true, deletedAt: true, grade: true, gradeRefined: true, findingsCompleteAt: true,
} satisfies Prisma.AuditResultSelect;
const findingSelect = {
  id: true, title: true, severity: true, reviewedSeverity: true, category: true, filePath: true,
  lineNumber: true, description: true,
} satisfies Prisma.FindingSelect;

type MatchResult = Prisma.AuditResultGetPayload<{ select: typeof resultSelect }>;
type MatchClient = Pick<Prisma.TransactionClient, "domainResultMatch">;
type MatchAnswer = { pairs: DomainMatchPair[]; engine: AuditEngine | null; model: string | null };

async function readResults(
  client: Pick<Prisma.TransactionClient, "auditResult">,
  { auditRunId, newerResultId, olderResultId }: RunDomainMatchParams,
) {
  const results = await client.auditResult.findMany({
    where: {
      id: { in: [newerResultId, olderResultId] },
      auditRunId,
      auditRun: { deletedAt: null, project: { deletedAt: null } },
    },
    select: resultSelect,
  });
  const older = results.find(({ id }) => id === olderResultId);
  const newer = results.find(({ id }) => id === newerResultId);
  if (!older || !newer || older.id === newer.id || older.deletedAt === null ||
      older.auditPromptId !== newer.auditPromptId) return null;
  return { older, newer };
}

async function readInputs(
  client: Pick<Prisma.TransactionClient, "finding">,
  { older, newer }: { older: MatchResult; newer: MatchResult },
) {
  const rows = await client.finding.findMany({
    where: { OR: [visibleFindingsOfResultWhere(older), visibleFindingsOfResultWhere(newer)] },
    select: { ...findingSelect, auditResultId: true },
    orderBy: { id: "asc" },
  });
  const olderInputs: DomainMatchInputFinding[] = [];
  const newerInputs: DomainMatchInputFinding[] = [];
  for (const finding of rows) {
    const side = finding.auditResultId === older.id ? olderInputs : newerInputs;
    side.push(toDomainMatchInput(finding));
  }
  return { older: olderInputs, newer: newerInputs, hash: computeDomainMatchInputsHash(olderInputs, newerInputs) };
}

function pendingWhere({ id, inputsHash, updatedAt }: DomainResultMatch): Prisma.DomainResultMatchWhereInput {
  return { id, status: "PENDING", inputsHash, updatedAt };
}

function failedOutcome(match: DomainResultMatch, failure: MatchFailure): DomainMatchOutcome {
  const { id, auditRunId, newerResultId, olderResultId } = match;
  log.error("Domain finding match failed", { auditRunId, newerResultId, olderResultId, ...failure });
  return { status: "FAILED", matchId: id, ...failure };
}

async function outcomeAfterConcurrentWrite(client: MatchClient, match: DomainResultMatch): Promise<DomainMatchOutcome> {
  const current = await client.domainResultMatch.findUnique({ where: { id: match.id } });
  if (current?.inputsHash === match.inputsHash) {
    const pairs = current.status === "COMPLETED" ? parseStoredDomainMatchPairs(current.pairs) : null;
    if (pairs) return { status: "COMPLETED", matchId: match.id, pairs, marksMoved: 0 };
    const errorCode = DOMAIN_MATCH_ERROR_CODES.find((code) => code === current.errorCode);
    if (current.status === "FAILED" && errorCode && current.errorMessage) {
      // A concurrent writer may be running an earlier release. The column
      // alone cannot certify its text for a new response.
      return {
        status: "FAILED", matchId: match.id, errorCode,
        errorMessage: publicFailureText(current.errorMessage, { phase: "match", runId: match.auditRunId }),
      };
    }
  }

  return failedOutcome(match, { errorCode: "INPUTS_CHANGED", errorMessage: INPUTS_CHANGED_MESSAGE });
}

async function failMatch(client: MatchClient, match: DomainResultMatch, failure: MatchFailure): Promise<DomainMatchOutcome> {
  const updated = await client.domainResultMatch.updateMany({
    where: pendingWhere(match),
    data: { status: "FAILED", pairs: Prisma.DbNull, ...failure },
  });
  return updated.count > 0 ? failedOutcome(match, failure) : outcomeAfterConcurrentWrite(client, match);
}

async function publishMatch(
  params: RunDomainMatchParams,
  match: DomainResultMatch,
  { pairs, engine, model }: MatchAnswer,
): Promise<DomainMatchOutcome> {
  return prisma.$transaction(async (tx) => {
    const results = await readResults(tx, params);
    if (!results || !isMatchableResult(results.older) || !isMatchableResult(results.newer) ||
        (await readInputs(tx, results)).hash !== match.inputsHash) {
      return failMatch(tx, match, { errorCode: "INPUTS_CHANGED", errorMessage: INPUTS_CHANGED_MESSAGE });
    }

    const now = new Date();
    const shouldMoveMarks = match.trigger === "REAUDIT" && match.marksMovedAt === null;
    const updated = await tx.domainResultMatch.updateMany({
      where: pendingWhere(match),
      data: {
        pairs, status: "COMPLETED", matchedAt: now, engine, model,
        ...(shouldMoveMarks ? { marksMovedAt: now } : {}),
      },
    });
    if (updated.count === 0) return outcomeAfterConcurrentWrite(tx, match);

    const marksMoved = shouldMoveMarks
      ? await moveTriageMarks(tx, { newerResultId: match.newerResultId, pairs, now })
      : 0;
    return { status: "COMPLETED", matchId: match.id, pairs, marksMoved };
  }, { timeout: MATCH_PUBLISH_TIMEOUT_MS });
}

async function requestMatch(
  params: RunDomainMatchParams,
  { older, newer }: { older: DomainMatchInputFinding[]; newer: DomainMatchInputFinding[] },
): Promise<{ ok: true; answer: MatchAnswer } | { ok: false; failure: MatchFailure }> {
  let projectId: string | undefined;
  try {
    const run = await prisma.auditRun.findUniqueOrThrow({
      where: { id: params.auditRunId },
      select: {
        engine: true, engineModel: true, keySource: true,
        project: { select: { id: true, userId: true, useByok: true } },
      },
    });
    projectId = run.project.id;
    const payer = params.keySource ?? run.keySource;
    const engine = params.engine ?? run.engine ??
      (await resolveAuditBackend(null, {
        allowMissingApiKey: payer == null ? run.project.useByok : payer === "byok",
      })).engine;
    const engineModel = modelForDomain(engine, params.engineModel, run) ?? undefined;
    const { source: keySource, apiKey } = isAnthropicKeyEngine(engine)
      ? await resolveClaudeKeyForRun({ keySource: payer, project: run.project })
      : { source: "managed" as const };
    const { system, user, aliases } = buildDomainMatchPrompt(older, newer);
    const apiModel = getQualityModel();
    if (isPlatformBilledEngine(engine) && keySource === "managed") {
      const budget = new ReviewerBudget(validateEnv().AUDIT_RECONCILE_MATCH_BUDGET_USD);
      const inputTokens = Math.ceil((system.length + user.length) / 4);
      const outputTokens = 60 * older.length + 200;
      const estimate = engine === "openrouter"
        ? await computeOpenRouterCost(engineModel ?? defaultOpenRouterModelId(), inputTokens, outputTokens)
        : estimateCost(apiModel, inputTokens, outputTokens);
      if (!budget.claim(estimate)) {
        return {
          ok: false,
          failure: {
            errorCode: "BUDGET",
            errorMessage: publicFailureNote("The estimated match cost exceeds the budget."),
          },
        };
      }
    }

    const repoPath = await mkdtemp(join(tmpdir(), "vibeaudit-domain-match-"));
    try {
      const { response, viaCli } = await sendQualityPrompt(system, user, {
        apiModel, model: engineModel, engine, repoPath, cliTools: [],
        apiTimeoutMs: 90_000, cliTimeoutMs: 180_000, apiMaxAttempts: 1, keySource, apiKey,
        signal: params.signal,
      });
      const model = response.model || engineModel || apiModel;
      const { costUsdOverride, pricingFallback } = await resolveUsageCostOverride({
        viaCli, keySource, engine, requestedModel: engineModel, responseModel: model, fallbackModel: apiModel,
        inputTokens: response.inputTokens, outputTokens: response.outputTokens,
      });
      await recordUsage({
        userId: run.project.userId,
        projectId: run.project.id,
        auditRunId: params.auditRunId,
        auditResultId: params.newerResultId,
        kind: "DOMAIN_MATCH",
        model,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        cacheReadTokens: response.cacheReadInputTokens,
        cacheCreationTokens: response.cacheCreationInputTokens,
        costUsdOverride,
        ...(pricingFallback ? { metadata: { pricingFallback: true } } : {}),
      });

      const parsed = parseDomainMatchResponse(response.content, aliases);
      if (!parsed.ok) {
        return {
          ok: false,
          failure: {
            errorCode: "INVALID_RESPONSE",
            errorMessage: publicFailureText(parsed.error, { phase: "match", runId: params.auditRunId, projectId }),
          },
        };
      }
      const pairs = parsed.pairs.map((pair) => ({ ...pair, reason: redactSecrets(pair.reason).value ?? "" }));
      return { ok: true, answer: { pairs, engine, model } };
    } finally {
      await rm(repoPath, { recursive: true, force: true });
    }
  } catch (error) {
    // A canceled call is not an engine failure. The match row stays PENDING,
    // which the compare view offers to retry once no lock holds it.
    rethrowIfCanceled(error, params.signal);
    const message = error instanceof Error ? error.message : String(error);
    const isTimeout = classifyAnthropicError(error).kind === "timeout" || /timeout|timed out/i.test(message);
    return {
      ok: false,
      failure: {
        errorCode: isTimeout ? "TIMEOUT" : "ENGINE",
        errorMessage: publicFailureText(error, { phase: "match", runId: params.auditRunId, projectId }),
      },
    };
  }
}

export async function runDomainMatch(params: RunDomainMatchParams): Promise<DomainMatchOutcome> {
  const results = await readResults(prisma, params);
  if (!results) return { status: "SKIPPED", reason: "NOT_HISTORY" };
  if (!isGradedResult(results.older) || !isGradedResult(results.newer)) {
    return { status: "SKIPPED", reason: "NOT_GRADED" };
  }
  if (!isMatchableResult(results.older) || !isMatchableResult(results.newer)) {
    return { status: "SKIPPED", reason: "NOT_CERTIFIED" };
  }

  const inputs = await readInputs(prisma, results);
  const { auditRunId, newerResultId, olderResultId } = params;
  const where = { newerResultId_olderResultId: { newerResultId, olderResultId } };
  const existing = await prisma.domainResultMatch.findUnique({ where });
  const sameInputs = existing?.inputsHash === inputs.hash;
  if (existing?.status === "COMPLETED" && sameInputs) {
    const pairs = parseStoredDomainMatchPairs(existing.pairs);
    if (pairs) return { status: "COMPLETED", matchId: existing.id, pairs, marksMoved: 0 };
  }

  const trigger = existing ? (sameInputs ? existing.trigger : "ON_DEMAND") : params.trigger;
  const pending = { trigger, inputsHash: inputs.hash, promptVersion: DOMAIN_MATCH_PROMPT_VERSION };
  const match = await prisma.domainResultMatch.upsert({
    where,
    create: { auditRunId, newerResultId, olderResultId, ...pending },
    update: {
      ...pending, status: "PENDING", pairs: Prisma.DbNull, matchedAt: null, engine: null, model: null,
      errorCode: null, errorMessage: null,
    },
  });

  if (inputs.older.length === 0 || inputs.newer.length === 0) {
    return publishMatch(params, match, { pairs: [], engine: null, model: null });
  }
  if (Math.max(inputs.older.length, inputs.newer.length) > DOMAIN_MATCH_MAX_FINDINGS_PER_SIDE) {
    return failMatch(prisma, match, {
      errorCode: "TOO_LARGE",
      errorMessage: publicFailureNote(
        `Matching supports up to ${DOMAIN_MATCH_MAX_FINDINGS_PER_SIDE} visible findings per result.`
      ),
    });
  }

  const requested = await requestMatch(params, inputs);
  return requested.ok
    ? publishMatch(params, match, requested.answer)
    : failMatch(prisma, match, requested.failure);
}

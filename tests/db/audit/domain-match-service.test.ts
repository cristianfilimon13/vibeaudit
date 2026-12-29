import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdir, stat } from "node:fs/promises";
import { Prisma, type FindingStatus } from "@/generated/prisma";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import type { QualityPromptResult } from "@/lib/audit/quality-llm";
import type { RunDomainMatchParams } from "@/lib/audit/domain-match/types";
import { encryptAnthropicKey } from "@/lib/crypto/anthropic-key-encryption";
import { dbClient } from "../setup";

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
const sendQualityPrompt = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt }));
const computeOpenRouterCost = vi.hoisted(() => vi.fn());
// The fallback flag the price after a call returns; a case sets it.
const priceFallback = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost,
  // The price after a paid call, delegated to the compute stub.
  priceOpenRouterCall: async (model: string, input: number, output: number) => ({
    costUsd: Number(String(await computeOpenRouterCost(model, input, output))),
    pricingFallback: priceFallback.on,
  }),
}));
const logError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({ log: { error: logError, warn: vi.fn() } }));

import { runDomainMatch } from "@/lib/audit/domain-match/service";

type PairFixture = RunDomainMatchParams & { userId: string; projectId: string; promptId: string };
const fixtures: { userId: string; promptId?: string }[] = [];
const supersededAt = new Date("2026-11-01T00:00:00.000Z");
const defaultPairs = [{ old: "O1", new: "N1", reason: "Same control" }];

function response(content: string, viaCli = true): QualityPromptResult {
  return {
    viaCli,
    response: {
      content,
      model: viaCli ? "claude-cli-model" : "claude-sonnet-4-6",
      inputTokens: 100,
      outputTokens: 20,
      tokensUsed: 120,
      durationMs: 12,
    },
  };
}

beforeEach(() => {
  vi.stubEnv("AUDIT_RECONCILE_MATCH_BUDGET_USD", "0.25");
  sendQualityPrompt.mockReset().mockResolvedValue(response(JSON.stringify({ pairs: defaultPairs })));
  computeOpenRouterCost.mockReset().mockResolvedValue(new Prisma.Decimal("0.013"));
  priceFallback.on = false;
  logError.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const { userId, promptId } of fixtures.splice(0)) {
    await dbClient.user.delete({ where: { id: userId } });
    if (promptId) await dbClient.auditPrompt.delete({ where: { id: promptId } });
  }
});

async function seedPair(engine: RunDomainMatchParams["engine"] = "claude_cli"): Promise<PairFixture> {
  const suffix = crypto.randomUUID();
  const user = await dbClient.user.create({ data: { email: `domain-match-${suffix}@example.com` } });
  const fixture: { userId: string; promptId?: string } = { userId: user.id };
  fixtures.push(fixture);
  const project = await dbClient.project.create({
    data: { userId: user.id, name: suffix, slug: suffix, repoPath: "/unavailable/domain-match-repo" },
  });
  const prompt = await dbClient.auditPrompt.create({
    data: { domain: "ACCESSIBILITY", version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
      name: "Accessibility", content: "Audit accessibility" },
  });
  fixture.promptId = prompt.id;
  const run = await dbClient.auditRun.create({
    data: { projectId: project.id, slug: suffix, status: "COMPLETED", engine, keySource: "managed" },
  });
  const result = {
    auditRunId: run.id, auditPromptId: prompt.id, promptVersion: prompt.version,
    markdownRaw: "## Grade: B", grade: "B", findingsCompleteAt: supersededAt,
  };
  const older = await dbClient.auditResult.create({ data: { ...result, deletedAt: supersededAt } });
  const newer = await dbClient.auditResult.create({ data: result });
  return {
    auditRunId: run.id, olderResultId: older.id, newerResultId: newer.id, trigger: "ON_DEMAND",
    userId: user.id, projectId: project.id, promptId: prompt.id,
  };
}

function addFinding(
  fixture: PairFixture,
  side: "older" | "newer",
  fingerprint: string,
  overrides: Partial<Prisma.FindingUncheckedCreateInput> = {},
) {
  return dbClient.finding.create({ data: {
    auditResultId: side === "older" ? fixture.olderResultId : fixture.newerResultId,
    deletedAt: side === "older" ? supersededAt : null,
    severity: "HIGH", category: "Accessibility", title: "Unlabeled input",
    description: "A form control has no accessible label.", fingerprint, ...overrides,
  } });
}

function addFindingPair(fixture: PairFixture, status: FindingStatus = "OPEN") {
  return Promise.all([
    addFinding(fixture, "older", "older", { status }),
    addFinding(fixture, "newer", "newer"),
  ]);
}

function storedMatch(fixture: PairFixture) {
  return dbClient.domainResultMatch.findUniqueOrThrow({
    where: { newerResultId_olderResultId: {
      newerResultId: fixture.newerResultId, olderResultId: fixture.olderResultId,
    } },
  });
}

function storedFinding(id: string) {
  return dbClient.finding.findUniqueOrThrow({ where: { id } });
}

describe("domain result match service", () => {
  it("matches an empty visible side without calling the model", async () => {
    const fixture = await seedPair();
    await addFinding(fixture, "older", "hidden", { visibleInReport: false });
    await addFinding(fixture, "older", "previously-deleted", { deletedAt: new Date(0) });
    await addFinding(fixture, "newer", "visible");

    expect(await runDomainMatch(fixture)).toMatchObject({ status: "COMPLETED", pairs: [], marksMoved: 0 });
    expect(await storedMatch(fixture)).toMatchObject({ status: "COMPLETED", pairs: [], marksMovedAt: null });
    expect(sendQualityPrompt).not.toHaveBeenCalled();
  });

  it("records too-large results without calling the model", async () => {
    const fixture = await seedPair();
    await dbClient.finding.createMany({ data: Array.from({ length: 151 }, (_, i) => ({
      auditResultId: fixture.olderResultId, deletedAt: supersededAt, severity: "HIGH",
      category: "Accessibility", title: "Unlabeled input", description: "Missing label", fingerprint: `input-${i}`,
    })) });
    await addFinding(fixture, "newer", "visible");

    expect(await runDomainMatch(fixture)).toMatchObject({ status: "FAILED", errorCode: "TOO_LARGE" });
    expect(await storedMatch(fixture)).toMatchObject({ status: "FAILED", errorCode: "TOO_LARGE", pairs: null });
    expect(logError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      auditRunId: fixture.auditRunId, olderResultId: fixture.olderResultId,
      newerResultId: fixture.newerResultId, errorCode: "TOO_LARGE",
    }));
    expect(sendQualityPrompt).not.toHaveBeenCalled();
  });

  it("rejects over-budget managed calls while allowing a CLI call under the same cap", async () => {
    vi.stubEnv("AUDIT_RECONCILE_MATCH_BUDGET_USD", "0");
    const fixture = await seedPair("claude_api");
    await addFindingPair(fixture);

    expect(await runDomainMatch(fixture)).toMatchObject({ status: "FAILED", errorCode: "BUDGET" });
    expect(sendQualityPrompt).not.toHaveBeenCalled();
    expect(await runDomainMatch({ ...fixture, engine: "claude_cli" })).toMatchObject({ status: "COMPLETED" });
    expect(sendQualityPrompt).toHaveBeenCalledOnce();
  });

  it("uses the run's BYOK key and records no managed spend", async () => {
    vi.stubEnv("AUDIT_RECONCILE_MATCH_BUDGET_USD", "0");
    vi.stubEnv("ANTHROPIC_KEY_ENCRYPTION_KEY", "42".repeat(32));
    const fixture = await seedPair("claude_api");
    await addFindingPair(fixture);
    await dbClient.user.update({
      where: { id: fixture.userId }, data: { anthropicApiKeyEncrypted: encryptAnthropicKey("test-user-key") },
    });
    await dbClient.auditRun.update({ where: { id: fixture.auditRunId }, data: { keySource: "byok" } });
    sendQualityPrompt.mockResolvedValueOnce(response('{"pairs":[]}', false));

    expect(await runDomainMatch({ ...fixture, engine: undefined })).toMatchObject({ status: "COMPLETED" });
    expect(sendQualityPrompt).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.objectContaining({
      engine: "claude_api", keySource: "byok", apiKey: "test-user-key",
    }));
    const usage = await dbClient.apiUsage.findFirstOrThrow({ where: { auditRunId: fixture.auditRunId } });
    expect(Number(usage.costUsd)).toBe(0);
  });

  it("uses the BYOK re-audit selection for matching without changing the original CLI run", async () => {
    vi.stubEnv("AUDIT_RECONCILE_MATCH_BUDGET_USD", "0");
    vi.stubEnv("ANTHROPIC_KEY_ENCRYPTION_KEY", "42".repeat(32));
    const fixture = await seedPair("codex_cli");
    await addFindingPair(fixture);
    await dbClient.user.update({
      where: { id: fixture.userId }, data: { anthropicApiKeyEncrypted: encryptAnthropicKey("test-user-key") },
    });
    sendQualityPrompt.mockResolvedValueOnce(response('{"pairs":[]}', false));
    const outcome = await runDomainMatch({
      ...fixture, trigger: "REAUDIT", engine: "claude_api", keySource: "byok",
    });
    expect(outcome.status).toBe("COMPLETED");
    expect(sendQualityPrompt.mock.calls[0][2]).toMatchObject({ keySource: "byok", apiKey: "test-user-key" });
    const where = { auditRunId: fixture.auditRunId };
    expect(Number((await dbClient.apiUsage.findFirstOrThrow({ where })).costUsd)).toBe(0);
    expect(await dbClient.auditRun.findUniqueOrThrow({ where: { id: fixture.auditRunId } }))
      .toMatchObject({ engine: "codex_cli", keySource: "managed" });
  });

  it("uses the selected OpenRouter model for the estimate and provider cost for usage", async () => {
    const fixture = await seedPair("openrouter");
    await addFindingPair(fixture);
    await dbClient.auditRun.update({
      where: { id: fixture.auditRunId }, data: { engineModel: "test/requested-model" },
    });
    const reply = response('{"pairs":[]}', false);
    reply.response.model = "test/billed-model";
    sendQualityPrompt.mockResolvedValueOnce(reply);

    expect(await runDomainMatch({ ...fixture, engine: undefined })).toMatchObject({ status: "COMPLETED" });
    expect(computeOpenRouterCost).toHaveBeenNthCalledWith(1, "test/requested-model", expect.any(Number), 260);
    expect(computeOpenRouterCost).toHaveBeenNthCalledWith(2, "test/billed-model", 100, 20);
    expect(sendQualityPrompt).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.objectContaining({
      engine: "openrouter", model: "test/requested-model",
    }));
    const usage = await dbClient.apiUsage.findFirstOrThrow({ where: { auditRunId: fixture.auditRunId } });
    expect(Number(usage.costUsd)).toBe(0.013);
  });

  it("flags an OpenRouter match priced at the conservative fallback on its ledger row", async () => {
    priceFallback.on = true;
    const fixture = await seedPair("openrouter");
    await addFindingPair(fixture);
    sendQualityPrompt.mockResolvedValueOnce(response('{"pairs":[]}', false));

    expect(await runDomainMatch({ ...fixture, engine: undefined })).toMatchObject({ status: "COMPLETED" });
    const usage = await dbClient.apiUsage.findFirstOrThrow({ where: { auditRunId: fixture.auditRunId } });
    expect(usage.kind).toBe("DOMAIN_MATCH");
    expect(usage.metadata).toEqual({ pricingFallback: true });
  });

  it.each(["INVALID_RESPONSE", "ENGINE"] as const)(
    "keeps internal details out of the match row and result for %s",
    async (errorCode) => {
      const fixture = await seedPair();
      await addFindingPair(fixture);
      const detail = "invalid /srv/clones/p1 sk-test1234567890abcdef";
      if (errorCode === "ENGINE") sendQualityPrompt.mockRejectedValueOnce(new Error(detail));
      else sendQualityPrompt.mockResolvedValueOnce(response(detail));

      const failure = {
        status: "FAILED",
        errorCode,
        errorMessage: `Finding match failed. The details are in the server log (run ${fixture.auditRunId}).`,
      };
      const outcome = await runDomainMatch(fixture);
      expect(await storedMatch(fixture)).toMatchObject(failure);
      expect(outcome).toMatchObject(failure);
      expect(logError).toHaveBeenCalledWith("failure_text_detail", expect.objectContaining({
        phase: "match", runId: fixture.auditRunId, projectId: fixture.projectId,
      }));
    },
  );

  it("records usage for an invalid response", async () => {
    const fixture = await seedPair();
    await addFindingPair(fixture);
    sendQualityPrompt.mockResolvedValueOnce(response('{"pairs":[{"old":"O2","new":"N1","reason":"unknown"}]}'));

    expect(await runDomainMatch(fixture)).toMatchObject({ status: "FAILED", errorCode: "INVALID_RESPONSE" });
    const usage = await dbClient.apiUsage.findMany({ where: { auditRunId: fixture.auditRunId } });
    expect(usage).toMatchObject([{
      kind: "DOMAIN_MATCH", auditResultId: fixture.newerResultId, inputTokens: 100, outputTokens: 20,
    }]);
  });

  it.each([
    ["Claude CLI timeout after 180000ms", "TIMEOUT"],
    ["Engine execution failed", "ENGINE"],
  ])("records engine errors and removes the temporary workspace (%s)", async (message, errorCode) => {
    const fixture = await seedPair();
    await addFindingPair(fixture);
    let repoPath: string | undefined;
    sendQualityPrompt.mockImplementationOnce(async (_system, _user, opts) => {
      repoPath = opts.repoPath;
      expect(await readdir(opts.repoPath)).toEqual([]);
      expect(opts).toMatchObject({
        cliTools: [], apiTimeoutMs: 90_000, cliTimeoutMs: 180_000, apiMaxAttempts: 1,
      });
      throw new Error(message);
    });

    expect(await runDomainMatch(fixture)).toMatchObject({ status: "FAILED", errorCode });
    expect(await storedMatch(fixture)).toMatchObject({ status: "FAILED", errorCode, errorMessage: expect.any(String) });
    expect(repoPath).toBeDefined();
    if (repoPath) await expect(stat(repoPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("detects changed inputs before publishing and downgrades the subsequent retry to ON_DEMAND", async () => {
    const fixture = await seedPair();
    const [, newer] = await addFindingPair(fixture, "FALSE_POSITIVE");
    sendQualityPrompt.mockImplementationOnce(async () => {
      await dbClient.finding.update({ where: { id: newer.id }, data: { title: "Changed title" } });
      return response(JSON.stringify({ pairs: defaultPairs }));
    });

    expect(await runDomainMatch({ ...fixture, trigger: "REAUDIT" }))
      .toMatchObject({ status: "FAILED", errorCode: "INPUTS_CHANGED" });
    const failed = await storedMatch(fixture);
    expect(failed).toMatchObject({ trigger: "REAUDIT", pairs: null, marksMovedAt: null });
    expect(await runDomainMatch(fixture)).toMatchObject({ status: "COMPLETED", marksMoved: 0 });
    expect(await storedMatch(fixture)).toMatchObject({ id: failed.id, trigger: "ON_DEMAND", marksMovedAt: null });
    expect(await storedFinding(newer.id)).toMatchObject({ status: "OPEN", markMovedFromId: null });
  });

  it("returns the pairs a concurrent writer published and moves no marks itself", async () => {
    const fixture = await seedPair();
    const [, newer] = await addFindingPair(fixture, "FALSE_POSITIVE");
    const concurrentPairs = [{ olderFindingId: "O1", newerFindingId: "N1", reason: "Published by the other request" }];
    sendQualityPrompt.mockImplementationOnce(async () => {
      const pending = await storedMatch(fixture);
      await dbClient.domainResultMatch.update({
        where: { id: pending.id },
        data: { status: "COMPLETED", pairs: concurrentPairs, matchedAt: new Date() },
      });
      return response(JSON.stringify({ pairs: defaultPairs }));
    });

    const outcome = await runDomainMatch({ ...fixture, trigger: "REAUDIT" });
    const stored = await storedMatch(fixture);
    expect(outcome).toEqual({ status: "COMPLETED", matchId: stored.id, pairs: concurrentPairs, marksMoved: 0 });
    expect(stored).toMatchObject({ status: "COMPLETED", pairs: concurrentPairs, marksMovedAt: null });
    expect(await storedFinding(newer.id)).toMatchObject({ status: "OPEN", markMovedFromId: null });
  });

  it("reports a concurrent failure without echoing or overwriting the other writer's detail", async () => {
    const fixture = await seedPair();
    await addFindingPair(fixture);
    const detail = "The other request failed in /srv/clones/p1 sk-test1234567890abcdef";
    sendQualityPrompt.mockImplementationOnce(async () => {
      const pending = await storedMatch(fixture);
      await dbClient.domainResultMatch.update({
        where: { id: pending.id },
        data: { status: "FAILED", errorCode: "INVALID_RESPONSE", errorMessage: detail },
      });
      return response(JSON.stringify({ pairs: defaultPairs }));
    });

    expect(await runDomainMatch(fixture)).toMatchObject({
      status: "FAILED",
      errorCode: "INVALID_RESPONSE",
      errorMessage: `Finding match failed. The details are in the server log (run ${fixture.auditRunId}).`,
    });
    expect(await storedMatch(fixture)).toMatchObject({
      status: "FAILED", pairs: null, errorCode: "INVALID_RESPONSE", errorMessage: detail,
    });
  });

  it("completes a superseded pair using its historical findings without moving marks", async () => {
    const fixture = await seedPair();
    const [, newer] = await addFindingPair(fixture, "FALSE_POSITIVE");
    const replacedAt = new Date("2026-11-02T00:00:00.000Z");
    sendQualityPrompt.mockImplementationOnce(async () => {
      await dbClient.$transaction([
        dbClient.auditResult.update({ where: { id: fixture.newerResultId }, data: { deletedAt: replacedAt } }),
        dbClient.finding.update({ where: { id: newer.id }, data: { deletedAt: replacedAt } }),
      ]);
      return response(JSON.stringify({ pairs: defaultPairs }));
    });

    expect(await runDomainMatch({ ...fixture, trigger: "REAUDIT" })).toMatchObject({ status: "COMPLETED", marksMoved: 0 });
    expect(await storedFinding(newer.id)).toMatchObject({ status: "OPEN", markMovedFromId: null });
  });

  it("moves both marks once, redacts reasons and reuses a completed result", async () => {
    const fixture = await seedPair();
    const [older, newer] = await addFindingPair(fixture, "FALSE_POSITIVE");
    const risk = await dbClient.acceptedRisk.create({
      data: { projectId: fixture.projectId, arId: "AR-1", title: "Accepted", domains: [] },
    });
    const olderRisk = await addFinding(fixture, "older", "old-risk", {
      title: "Second control", status: "ACCEPTED_RISK", acceptedRiskId: risk.id,
    });
    const newerRisk = await addFinding(fixture, "newer", "new-risk", { title: "Second control" });
    // Read the aliases from the exact payload the provider receives.
    sendQualityPrompt.mockImplementationOnce(async (_system, user) => {
      const inputs = JSON.parse(user) as {
        older: { alias: string; title: string }[]; newer: { alias: string; title: string }[];
      };
      expect(inputs.older).toHaveLength(2);
      expect(inputs.newer).toHaveLength(2);
      return response(JSON.stringify({ pairs: [
        {
          old: inputs.older.find((input) => input.title === older.title)?.alias,
          new: inputs.newer.find((input) => input.title === newer.title)?.alias,
          reason: "Same label sk-test-secretreason",
        },
        {
          old: inputs.older.find((input) => input.title === olderRisk.title)?.alias,
          new: inputs.newer.find((input) => input.title === newerRisk.title)?.alias,
          reason: "Same second control",
        },
      ] }));
    });

    expect(await runDomainMatch({ ...fixture, trigger: "REAUDIT" }))
      .toMatchObject({ status: "COMPLETED", marksMoved: 2 });
    const match = await storedMatch(fixture);
    expect(match).toMatchObject({
      marksMovedAt: expect.any(Date), matchedAt: expect.any(Date), engine: "claude_cli", model: "claude-cli-model",
      pairs: expect.arrayContaining([expect.objectContaining({ reason: "Same label sk-***REDACTED***" })]),
    });
    expect(await storedFinding(newer.id)).toMatchObject({
      status: "FALSE_POSITIVE", visibleInReport: true, markMovedFromId: older.id,
    });
    expect(await storedFinding(newerRisk.id)).toMatchObject({
      status: "ACCEPTED_RISK", acceptedRiskId: risk.id, markMovedFromId: olderRisk.id,
    });
    await dbClient.finding.update({ where: { id: newer.id }, data: { status: "OPEN", markMovedFromId: null } });
    expect(await runDomainMatch(fixture)).toMatchObject({ status: "COMPLETED", matchId: match.id, marksMoved: 0 });
    expect(sendQualityPrompt).toHaveBeenCalledOnce();
    expect(await storedFinding(newer.id)).toMatchObject({ status: "OPEN", markMovedFromId: null });
  });

  it("moves a mark only to the paired one of two newer findings with the same title and file", async () => {
    const fixture = await seedPair();
    const place = { filePath: "src/form.tsx" };
    const older = await addFinding(fixture, "older", "older", { ...place, status: "FALSE_POSITIVE" });
    const paired = await addFinding(fixture, "newer", "newer-1", { ...place, description: "The email input." });
    const other = await addFinding(fixture, "newer", "newer-2", { ...place, description: "The phone input." });
    sendQualityPrompt.mockImplementationOnce(async (_system, user) => {
      const inputs = JSON.parse(user) as { newer: { alias: string; description: string }[] };
      expect(inputs.newer).toHaveLength(2);
      const chosen = inputs.newer.find((input) => input.description === paired.description);
      return response(JSON.stringify({ pairs: [{ old: "O1", new: chosen?.alias, reason: "Same input" }] }));
    });

    expect(await runDomainMatch({ ...fixture, trigger: "REAUDIT" }))
      .toMatchObject({ status: "COMPLETED", marksMoved: 1 });
    expect(await storedFinding(paired.id)).toMatchObject({ status: "FALSE_POSITIVE", markMovedFromId: older.id });
    expect(await storedFinding(other.id)).toMatchObject({ status: "OPEN", markMovedFromId: null });
  });

  it("retains REAUDIT intent for a same-input ON_DEMAND retry after failure", async () => {
    const fixture = await seedPair();
    const [older, newer] = await addFindingPair(fixture, "FALSE_POSITIVE");
    sendQualityPrompt.mockRejectedValueOnce(new Error("Engine failure"));

    expect(await runDomainMatch({ ...fixture, trigger: "REAUDIT" })).toMatchObject({ status: "FAILED" });
    const failed = await storedMatch(fixture);
    expect(await runDomainMatch(fixture)).toMatchObject({ status: "COMPLETED", matchId: failed.id, marksMoved: 1 });
    expect(await storedMatch(fixture)).toMatchObject({ trigger: "REAUDIT", marksMovedAt: expect.any(Date) });
    expect(await storedFinding(newer.id)).toMatchObject({ status: "FALSE_POSITIVE", markMovedFromId: older.id });
  });

  it("never moves marks on a new ON_DEMAND match", async () => {
    const fixture = await seedPair();
    const [, newer] = await addFindingPair(fixture, "FALSE_POSITIVE");
    expect(await runDomainMatch(fixture)).toMatchObject({ status: "COMPLETED", marksMoved: 0 });
    expect(await storedMatch(fixture)).toMatchObject({ trigger: "ON_DEMAND", marksMovedAt: null });
    expect(await storedFinding(newer.id)).toMatchObject({ status: "OPEN", markMovedFromId: null });
  });

  it.each([
    [{ findingsCompleteAt: null }, "NOT_CERTIFIED"],
    [{ grade: null }, "NOT_GRADED"],
  ] as const)("skips incomplete or ungraded results without creating a match (%j)", async (data, reason) => {
    const fixture = await seedPair();
    await dbClient.auditResult.update({ where: { id: fixture.newerResultId }, data });

    expect(await runDomainMatch(fixture)).toEqual({ status: "SKIPPED", reason });
    expect(await dbClient.domainResultMatch.count({ where: { auditRunId: fixture.auditRunId } })).toBe(0);
    expect(sendQualityPrompt).not.toHaveBeenCalled();
  });

  it("gives the signal to the quality call", async () => {
    const fixture = await seedPair();
    await addFindingPair(fixture);
    const controller = new AbortController();

    expect(await runDomainMatch({ ...fixture, signal: controller.signal }))
      .toMatchObject({ status: "COMPLETED" });
    expect(sendQualityPrompt).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.objectContaining({
      signal: controller.signal,
    }));
  });

  it("lets a cancel through instead of recording an engine failure", async () => {
    const fixture = await seedPair("claude_api");
    await addFindingPair(fixture, "FALSE_POSITIVE");
    const controller = new AbortController();
    let repoPath: string | undefined;
    // The API SDKs reject an aborted request with their own error type.
    sendQualityPrompt.mockImplementationOnce(async (_system, _user, opts) => {
      repoPath = opts.repoPath;
      controller.abort();
      throw new Error("Request was aborted.");
    });

    await expect(runDomainMatch({ ...fixture, trigger: "REAUDIT", signal: controller.signal }))
      .rejects.toBeInstanceOf(AuditCanceledError);
    expect(await storedMatch(fixture)).toMatchObject({
      status: "PENDING", errorCode: null, errorMessage: null, marksMovedAt: null,
    });
    expect(logError).not.toHaveBeenCalled();
    if (repoPath) await expect(stat(repoPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lets an AuditCanceledError from a CLI call through", async () => {
    const fixture = await seedPair();
    await addFindingPair(fixture);
    sendQualityPrompt.mockRejectedValueOnce(new AuditCanceledError());

    await expect(runDomainMatch(fixture)).rejects.toBeInstanceOf(AuditCanceledError);
    expect(await storedMatch(fixture)).toMatchObject({ status: "PENDING", errorCode: null });
  });

  it("skips pairs outside the same run and prompt history", async () => {
    const fixture = await seedPair();
    const other = await seedPair();
    expect(await runDomainMatch({ ...fixture, olderResultId: other.olderResultId }))
      .toEqual({ status: "SKIPPED", reason: "NOT_HISTORY" });
    expect(await runDomainMatch({ ...fixture, olderResultId: fixture.newerResultId }))
      .toEqual({ status: "SKIPPED", reason: "NOT_HISTORY" });
    expect(await dbClient.domainResultMatch.count({ where: { auditRunId: fixture.auditRunId } })).toBe(0);
  });
});

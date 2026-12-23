import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditDomain, Prisma } from "@/generated/prisma";
import type { QualityPromptResult } from "@/lib/audit/quality-llm";
import type {
  DomainCompareResponse,
  DomainFindingLabelsResponse,
  DomainHistoryResponse,
} from "@/lib/audit/domain-match/compare-types";
import { dbClient } from "../setup";

// Domain-compare seams on real rows. Each route test mocks Prisma, so it checks one side
// against a hand-written copy of the other. Here the match service writes the pairs,
// the hash and the moved marks, and the history, compare, match and run-findings
// routes read them back. Redis (locks, rate limit) and the model stay mocked.

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
const sendQualityPrompt = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt }));
vi.mock("@/lib/audit/openrouter-pricing", () => ({ computeOpenRouterCost: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
const getAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/helpers")>()),
  getAuthSession,
}));
vi.mock("@/lib/api/rate-limit-user", () => ({ enforceUserRateLimit: vi.fn().mockResolvedValue(null) }));
const matchLock = vi.hoisted(() => ({
  acquireDomainMatchLock: vi.fn(),
  releaseDomainMatchLock: vi.fn(),
  isDomainMatchLockHeld: vi.fn(),
}));
vi.mock("@/lib/audit/domain-match-lock", () => matchLock);
vi.mock("@/lib/audit/audit-one-lock", () => ({ readAuditOneLock: vi.fn().mockResolvedValue({ status: "idle" }) }));

import { runDomainMatch } from "@/lib/audit/domain-match/service";
import { GET as getHistory } from "@/app/api/runs/[id]/domains/[domain]/history/route";
import { GET as getLabels } from "@/app/api/runs/[id]/domains/[domain]/finding-labels/route";
import { GET as getCompare } from "@/app/api/runs/[id]/domains/[domain]/compare/[olderResultId]/route";
import { POST as postMatch } from "@/app/api/runs/[id]/domains/[domain]/compare/[olderResultId]/match/route";
import { GET as getRunFindings } from "@/app/api/runs/[id]/findings/route";

const cleanup: { userIds: string[]; promptIds: string[] } = { userIds: [], promptIds: [] };
const olderCreatedAt = new Date("2026-11-20T09:00:00.000Z");
const supersededAt = new Date("2026-11-25T09:00:00.000Z");

type Flow = Awaited<ReturnType<typeof seedFlow>>;

function response(content: string): QualityPromptResult {
  return {
    viaCli: true,
    response: { content, model: "claude-cli-model", inputTokens: 100, outputTokens: 20, tokensUsed: 120, durationMs: 12 },
  };
}

// The model pairs findings that carry the same title, by the aliases the prompt gave them.
function pairByTitle(_system: string, user: string) {
  const { older, newer } = JSON.parse(user) as Record<"older" | "newer", { alias: string; title: string }[]>;
  const pairs = older.flatMap((o) => newer
    .filter((n) => n.title === o.title)
    .map((n) => ({ old: o.alias, new: n.alias, reason: "Same problem in the same place" })));
  return Promise.resolve(response(JSON.stringify({ pairs })));
}

beforeEach(() => {
  vi.stubEnv("AUDIT_RECONCILE_MATCH_BUDGET_USD", "0.25");
  sendQualityPrompt.mockReset().mockImplementation(pairByTitle);
  getAuthSession.mockReset();
  matchLock.acquireDomainMatchLock.mockReset().mockResolvedValue("lock-token");
  matchLock.releaseDomainMatchLock.mockReset().mockResolvedValue(undefined);
  matchLock.isDomainMatchLockHeld.mockReset().mockResolvedValue(false);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // Cascades project → runs → results → findings → matches, and the usage rows.
  await dbClient.user.deleteMany({ where: { id: { in: cleanup.userIds.splice(0) } } });
  await dbClient.auditPrompt.deleteMany({ where: { id: { in: cleanup.promptIds.splice(0) } } });
});

async function createUser(label: string) {
  const user = await dbClient.user.create({ data: { email: `${label}-${crypto.randomUUID()}@example.com` } });
  cleanup.userIds.push(user.id);
  return user;
}

async function createPrompt(domain: AuditDomain) {
  const prompt = await dbClient.auditPrompt.create({
    data: { domain, version: 100_000_000 + Math.floor(Math.random() * 900_000_000), name: domain, content: `Audit ${domain}` },
  });
  cleanup.promptIds.push(prompt.id);
  return prompt;
}

async function seedFlow() {
  const suffix = crypto.randomUUID();
  const user = await createUser("domain-compare-flow");
  const project = await dbClient.project.create({
    data: { userId: user.id, name: "Shopfront", slug: suffix, repoPath: "/unavailable/domain-compare-flow" },
  });
  const [accessibility, security] = await Promise.all([createPrompt("ACCESSIBILITY"), createPrompt("SECURITY")]);
  const run = await dbClient.auditRun.create({
    data: { projectId: project.id, slug: suffix, runNumber: 24, status: "COMPLETED", engine: "claude_cli", keySource: "managed" },
  });
  const otherRun = await dbClient.auditRun.create({
    data: { projectId: project.id, slug: `${suffix}-other`, runNumber: 23, status: "COMPLETED", engine: "claude_cli", keySource: "managed" },
  });
  const graded = (runId: string, prompt: { id: string; version: number }) => ({
    auditRunId: runId, auditPromptId: prompt.id, promptVersion: prompt.version,
    markdownRaw: "## Grade: B", grade: "B", findingsCompleteAt: supersededAt,
  });
  const older = await dbClient.auditResult.create({
    data: { ...graded(run.id, accessibility), createdAt: olderCreatedAt, deletedAt: supersededAt },
  });
  const live = await dbClient.auditResult.create({ data: { ...graded(run.id, accessibility), createdAt: supersededAt } });
  const securityLive = await dbClient.auditResult.create({ data: graded(run.id, security) });
  const otherRunOlder = await dbClient.auditResult.create({
    data: { ...graded(otherRun.id, accessibility), createdAt: olderCreatedAt, deletedAt: supersededAt },
  });

  const finding = (auditResultId: string, title: string, data: Partial<Prisma.FindingUncheckedCreateInput> = {}) =>
    dbClient.finding.create({ data: {
      auditResultId, severity: "HIGH", category: "Accessibility", title,
      description: `${title} on the checkout form.`, fingerprint: crypto.randomUUID(), ...data,
    } });
  // A superseded result keeps the findings it had when it was replaced.
  const olderInput = await finding(older.id, "Unlabeled input", { status: "FALSE_POSITIVE", deletedAt: supersededAt });
  const olderAlt = await finding(older.id, "Missing alt text", { deletedAt: supersededAt });
  const liveInput = await finding(live.id, "Unlabeled input");
  const liveContrast = await finding(live.id, "Low contrast", { severity: "MEDIUM" });
  const liveHidden = await finding(live.id, "Hidden by refinement", { visibleInReport: false });
  const liveDeleted = await finding(live.id, "Deleted duplicate", { deletedAt: new Date("2026-11-26T00:00:00.000Z") });

  return {
    user, run, older, live, securityLive, otherRunOlder,
    olderInput, olderAlt, liveInput, liveContrast, liveHidden, liveDeleted,
  };
}

function signIn(userId: string | null) {
  getAuthSession.mockResolvedValue(userId ? { user: { id: userId } } : null);
}

function routeArgs(runId: string, domain: string, olderResultId: string) {
  const url = `http://localhost/api/runs/${runId}/domains/${domain}/compare/${olderResultId}`;
  return [new NextRequest(url), { params: Promise.resolve({ id: runId, domain, olderResultId }) }] as const;
}

function readHistory(runId: string, domain: string) {
  return getHistory(
    new NextRequest(`http://localhost/api/runs/${runId}/domains/${domain}/history`),
    { params: Promise.resolve({ id: runId, domain }) },
  );
}

function readLabels(runId: string, domain: string) {
  return getLabels(
    new NextRequest(`http://localhost/api/runs/${runId}/domains/${domain}/finding-labels`),
    { params: Promise.resolve({ id: runId, domain }) },
  );
}

function readCompare(runId: string, olderResultId: string, domain = "ACCESSIBILITY") {
  return getCompare(...routeArgs(runId, domain, olderResultId));
}

function requestMatch(runId: string, olderResultId: string, domain = "ACCESSIBILITY") {
  return postMatch(...routeArgs(runId, domain, olderResultId));
}

function matchAfterReaudit(flow: Flow) {
  return runDomainMatch({
    auditRunId: flow.run.id, olderResultId: flow.older.id, newerResultId: flow.live.id,
    trigger: "REAUDIT", engine: "claude_cli",
  });
}

describe("domain comparison flow (real Postgres)", () => {
  it("shows the pairs a re-audit match wrote, with the moved mark, on every reader", async () => {
    const flow = await seedFlow();
    expect(await matchAfterReaudit(flow)).toMatchObject({ status: "COMPLETED", marksMoved: 1 });
    signIn(flow.user.id);

    const compareResponse = await readCompare(flow.run.id, flow.older.id);
    expect(compareResponse.status).toBe(200);
    const compare = (await compareResponse.json()) as DomainCompareResponse;
    // The reader's hash over the visible rows equals the writer's, so the stored pairs count.
    expect(compare.match).toMatchObject({
      status: "COMPLETED", trigger: "REAUDIT", stale: false, retryable: false, inProgress: false,
    });
    expect(compare.blocked).toBeNull();
    expect(compare.sideBySide).toBeNull();
    expect(compare.groups!.fixed.map(({ id }) => id)).toEqual([flow.olderAlt.id]);
    expect(compare.groups!.new.map(({ id }) => id)).toEqual([flow.liveContrast.id]);
    expect(compare.groups!.stillThere).toEqual([expect.objectContaining({
      newer: expect.objectContaining({
        id: flow.liveInput.id,
        status: "FALSE_POSITIVE",
        markMovedFrom: { id: flow.olderInput.id, title: "Unlabeled input", status: "FALSE_POSITIVE", resultCreatedAt: olderCreatedAt.toISOString() },
      }),
      older: [expect.objectContaining({ id: flow.olderInput.id, status: "FALSE_POSITIVE" })],
    })]);

    const historyResponse = await readHistory(flow.run.id, "ACCESSIBILITY");
    expect(historyResponse.status).toBe(200);
    expect((await historyResponse.json()) as DomainHistoryResponse).toMatchObject({
      live: { resultId: flow.live.id, visibleFindingCount: 2, certified: true, matchState: null },
      history: [{ resultId: flow.older.id, visibleFindingCount: 2, certified: true, matchState: "COMPLETED" }],
      // The compare page breadcrumb names the project and the run from this payload.
      run: { runNumber: 24, projectName: "Shopfront" },
    });

    const findingsResponse = await getRunFindings(
      new NextRequest(`http://localhost/api/runs/${flow.run.id}/findings?limit=100`),
      { params: Promise.resolve({ id: flow.run.id }) },
    );
    expect(findingsResponse.status).toBe(200);
    const { data } = (await findingsResponse.json()) as { data: { id: string; status: string; markMovedFrom: unknown }[] };
    expect(data.find(({ id }) => id === flow.liveInput.id)).toMatchObject({
      status: "FALSE_POSITIVE",
      markMovedFrom: { id: flow.olderInput.id, title: "Unlabeled input", status: "FALSE_POSITIVE", resultCreatedAt: olderCreatedAt.toISOString() },
    });
    expect(data.find(({ id }) => id === flow.liveContrast.id)).toMatchObject({ markMovedFrom: null });
  });

  it("labels each visible live finding New or Still there from the stored match", async () => {
    const flow = await seedFlow();
    signIn(flow.user.id);

    // Before the match there is nothing to tell New from Still there.
    expect(await (await readLabels(flow.run.id, "ACCESSIBILITY")).json()).toEqual({ labels: {} });

    await matchAfterReaudit(flow);
    const response = await readLabels(flow.run.id, "ACCESSIBILITY");
    expect(response.status).toBe(200);
    // The hidden and the deleted live findings get no label.
    expect((await response.json()) as DomainFindingLabelsResponse).toEqual({
      labels: {
        [flow.liveInput.id]: { kind: "STILL_THERE", since: olderCreatedAt.toISOString(), orEarlier: false },
        [flow.liveContrast.id]: { kind: "NEW" },
      },
    });
    // A domain with only its live result has no label.
    expect(await (await readLabels(flow.run.id, "SECURITY")).json()).toEqual({ labels: {} });
  });

  it("falls back to side by side when the findings change after the match, and re-matches on request", async () => {
    const flow = await seedFlow();
    await matchAfterReaudit(flow);
    const keyboardTrap = await dbClient.finding.create({ data: {
      auditResultId: flow.live.id, severity: "CRITICAL", category: "Accessibility", title: "Keyboard trap",
      description: "Focus cannot leave the date picker.", fingerprint: crypto.randomUUID(),
    } });
    signIn(flow.user.id);

    const stale = (await (await readCompare(flow.run.id, flow.older.id)).json()) as DomainCompareResponse;
    expect(stale.match).toMatchObject({ status: "COMPLETED", stale: true, retryable: true });
    expect(stale.groups).toBeNull();
    expect(stale.sideBySide!.newer.map(({ id }) => id)).toContain(keyboardTrap.id);

    const matchResponse = await requestMatch(flow.run.id, flow.older.id);
    expect(matchResponse.status).toBe(200);
    const rematched = (await matchResponse.json()) as DomainCompareResponse;
    expect(rematched.match).toMatchObject({ status: "COMPLETED", trigger: "ON_DEMAND", stale: false, retryable: false });
    expect(rematched.groups!.new.map(({ id }) => id).sort()).toEqual([flow.liveContrast.id, keyboardTrap.id].sort());
    expect(matchLock.releaseDomainMatchLock).toHaveBeenCalledWith(flow.live.id, flow.older.id, "lock-token");
    expect(sendQualityPrompt).toHaveBeenCalledTimes(2);

    // The GET that follows reads the same stored match the POST answered with.
    const reread = (await (await readCompare(flow.run.id, flow.older.id)).json()) as DomainCompareResponse;
    expect(reread).toEqual(rematched);
  });

  it("answers a fresh completed match without the lock or the model", async () => {
    const flow = await seedFlow();
    await matchAfterReaudit(flow);
    signIn(flow.user.id);

    expect((await requestMatch(flow.run.id, flow.older.id)).status).toBe(200);
    expect(matchLock.acquireDomainMatchLock).not.toHaveBeenCalled();
    expect(sendQualityPrompt).toHaveBeenCalledTimes(1);
  });

  it("refuses every surface to a visitor without a session and to another user", async () => {
    const flow = await seedFlow();
    await matchAfterReaudit(flow);
    sendQualityPrompt.mockClear();

    signIn(null);
    expect((await readHistory(flow.run.id, "ACCESSIBILITY")).status).toBe(401);
    expect((await readLabels(flow.run.id, "ACCESSIBILITY")).status).toBe(401);
    expect((await readCompare(flow.run.id, flow.older.id)).status).toBe(401);
    expect((await requestMatch(flow.run.id, flow.older.id)).status).toBe(401);

    const stranger = await createUser("domain-compare-stranger");
    signIn(stranger.id);
    expect((await readHistory(flow.run.id, "ACCESSIBILITY")).status).toBe(404);
    expect((await readLabels(flow.run.id, "ACCESSIBILITY")).status).toBe(404);
    expect((await readCompare(flow.run.id, flow.older.id)).status).toBe(404);
    expect((await requestMatch(flow.run.id, flow.older.id)).status).toBe(404);
    const findings = await getRunFindings(
      new NextRequest(`http://localhost/api/runs/${flow.run.id}/findings`),
      { params: Promise.resolve({ id: flow.run.id }) },
    );
    expect(findings.status).toBe(404);
    expect(matchLock.acquireDomainMatchLock).not.toHaveBeenCalled();
    expect(sendQualityPrompt).not.toHaveBeenCalled();
  });

  it("compares only results from the same run and domain history", async () => {
    const flow = await seedFlow();
    signIn(flow.user.id);

    // The owner's own result, but from another run of the same domain.
    expect((await readCompare(flow.run.id, flow.otherRunOlder.id)).status).toBe(404);
    expect((await requestMatch(flow.run.id, flow.otherRunOlder.id)).status).toBe(404);
    // The owner's own result, but the live result of another domain in the same run.
    expect((await readCompare(flow.run.id, flow.securityLive.id)).status).toBe(404);
    expect((await requestMatch(flow.run.id, flow.securityLive.id)).status).toBe(404);
    // An older result asked for under the wrong domain.
    expect((await readCompare(flow.run.id, flow.older.id, "SECURITY")).status).toBe(404);
    expect(matchLock.acquireDomainMatchLock).not.toHaveBeenCalled();
    expect(sendQualityPrompt).not.toHaveBeenCalled();
    expect(await dbClient.domainResultMatch.count({ where: { auditRunId: flow.run.id } })).toBe(0);

    // A domain with only its live result has an empty history, not a 404.
    const history = (await (await readHistory(flow.run.id, "SECURITY")).json()) as DomainHistoryResponse;
    expect(history).toMatchObject({ live: { resultId: flow.securityLive.id }, history: [] });
    expect((await readHistory(flow.run.id, "PERFORMANCE")).status).toBe(404);
  });
});

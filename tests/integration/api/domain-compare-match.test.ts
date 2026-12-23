import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tooManyRequests } from "@/lib/api/helpers";
import { computeDomainMatchInputsHash } from "@/lib/audit/domain-match/inputs";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  rateLimit: vi.fn(),
  runDomainMatch: vi.fn(),
  readAuditOneLock: vi.fn(),
  acquireLock: vi.fn(),
  releaseLock: vi.fn(),
  isLockHeld: vi.fn(),
  db: {
    auditRun: { findFirst: vi.fn() },
    auditResult: { findFirst: vi.fn() },
    finding: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/logger", () => ({ log: { error: vi.fn() } }));
vi.mock("@/lib/api/rate-limit-user", () => ({ enforceUserRateLimit: mocks.rateLimit }));
vi.mock("@/lib/audit/domain-match/service", () => ({ runDomainMatch: mocks.runDomainMatch }));
vi.mock("@/lib/audit/audit-one-lock", () => ({ readAuditOneLock: mocks.readAuditOneLock }));
vi.mock("@/lib/audit/domain-match-lock", () => ({
  acquireDomainMatchLock: mocks.acquireLock,
  releaseDomainMatchLock: mocks.releaseLock,
  isDomainMatchLockHeld: mocks.isLockHeld,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    ...mocks.db,
    $transaction: (read: (tx: typeof mocks.db) => unknown) => read(mocks.db),
  },
}));

import { GET } from "@/app/api/runs/[id]/domains/[domain]/compare/[olderResultId]/route";
import { POST } from "@/app/api/runs/[id]/domains/[domain]/compare/[olderResultId]/match/route";

const run = { id: "run-1", engine: "openrouter", engineModel: "test-model" };
const userId = "user-1";
const live = {
  id: "newer-result",
  auditRunId: run.id,
  auditPromptId: "prompt-1",
  createdAt: new Date("2026-11-30T12:00:00Z"),
  deletedAt: null,
  grade: "A",
  gradeRefined: null,
  findingsCompleteAt: new Date("2026-11-30T12:00:00Z"),
  auditRun: { projectId: "project-1" },
};
const older = {
  ...live,
  id: "older-result",
  createdAt: new Date("2026-11-29T12:00:00Z"),
  deletedAt: live.createdAt,
};
const completed = {
  status: "COMPLETED",
  trigger: "ON_DEMAND",
  inputsHash: computeDomainMatchInputsHash([], []),
  errorCode: null,
  matchedAt: live.createdAt,
  marksMovedAt: null,
  pairs: [],
};
const failed = { ...completed, status: "FAILED", errorCode: "TIMEOUT", matchedAt: null, pairs: null };

const compareUrl = `http://localhost/api/runs/${run.id}/domains/SECURITY/compare/${older.id}`;
const makeContext = (domain: string, olderResultId = older.id) => ({
  params: Promise.resolve({ id: run.id, domain, olderResultId }),
});
const postMatch = (domain = "SECURITY", olderResultId = older.id) =>
  POST(new NextRequest(`${compareUrl}/match`, { method: "POST" }), makeContext(domain, olderResultId));

function queueComparison(match: object | null, newer: { grade: string | null; findingsCompleteAt: Date | null } = live) {
  mocks.db.auditResult.findFirst
    .mockResolvedValueOnce({ ...live, ...newer })
    .mockResolvedValueOnce({ ...older, olderMatches: match ? [match] : [] });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: userId } });
  mocks.rateLimit.mockResolvedValue(null);
  mocks.db.auditRun.findFirst.mockResolvedValue(run);
  mocks.db.finding.findMany.mockResolvedValue([]);
  mocks.readAuditOneLock.mockResolvedValue({ status: "idle" });
  mocks.isLockHeld.mockResolvedValue(false);
  mocks.acquireLock.mockResolvedValue("owner-token");
  mocks.releaseLock.mockResolvedValue(undefined);
  mocks.runDomainMatch.mockResolvedValue({ status: "COMPLETED", matchId: "match-1", pairs: [], marksMoved: 0 });
});

describe("POST domain comparison match", () => {
  it("requires a session before the rate limit and resource lookup", async () => {
    mocks.auth.mockResolvedValue(null);

    expect((await postMatch()).status).toBe(401);
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.db.auditResult.findFirst).not.toHaveBeenCalled();
  });

  it("returns the per-user rate limit response before reading the comparison", async () => {
    mocks.rateLimit.mockResolvedValue(tooManyRequests(30));

    const response = await postMatch();

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(mocks.rateLimit).toHaveBeenCalledExactlyOnceWith(userId, "domain-match", {
      windowMs: 60_000,
      maxRequests: 10,
    });
    expect(mocks.db.auditResult.findFirst).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid domain", async () => {
    const response = await postMatch("INVALID");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid domain" });
    expect(mocks.db.auditResult.findFirst).not.toHaveBeenCalled();
  });

  it("returns 404 for another user's run before acquiring a lock", async () => {
    mocks.db.auditResult.findFirst.mockResolvedValueOnce(null);

    expect((await postMatch()).status).toBe(404);
    expect(mocks.db.auditResult.findFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: {
        auditRunId: run.id,
        auditRun: { status: "COMPLETED", deletedAt: null, project: { userId, deletedAt: null } },
        deletedAt: null,
        auditPrompt: { domain: "SECURITY" },
      },
    }));
    expect(mocks.acquireLock).not.toHaveBeenCalled();
    expect(mocks.runDomainMatch).not.toHaveBeenCalled();
  });

  it("returns 404 for an older result outside the domain history", async () => {
    mocks.db.auditResult.findFirst.mockResolvedValueOnce(live).mockResolvedValueOnce(null);

    expect((await postMatch("SECURITY", "outside-history")).status).toBe(404);
    expect(mocks.db.auditResult.findFirst).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({ id: "outside-history", auditRunId: run.id, auditPromptId: live.auditPromptId }),
    }));
    expect(mocks.acquireLock).not.toHaveBeenCalled();
  });

  it.each([
    [{ grade: null, findingsCompleteAt: live.findingsCompleteAt }, "The newer result has no grade"],
    [{ grade: live.grade, findingsCompleteAt: null }, "These results were saved before complete-findings tracking, so they can't be matched"],
  ])("returns 409 for a blocked comparison (%j)", async (newer, error) => {
    queueComparison(completed, newer);

    const response = await postMatch();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error });
    expect(mocks.acquireLock).not.toHaveBeenCalled();
    expect(mocks.runDomainMatch).not.toHaveBeenCalled();
  });

  it("returns 409 when the pair lock is held even if the persisted match is fresh", async () => {
    queueComparison(completed);
    mocks.isLockHeld.mockResolvedValue(true);

    const response = await postMatch();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: expect.any(String) });
    expect(mocks.acquireLock).not.toHaveBeenCalled();
    expect(mocks.runDomainMatch).not.toHaveBeenCalled();
  });

  it("returns 409 during a project re-audit for a different domain", async () => {
    queueComparison(null);
    mocks.readAuditOneLock.mockResolvedValue({ status: "auditing", domain: "PERFORMANCE" });

    const response = await postMatch();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: expect.any(String) });
    expect(mocks.acquireLock).not.toHaveBeenCalled();
    expect(mocks.runDomainMatch).not.toHaveBeenCalled();
  });

  it("returns 409 when a concurrent request acquires the lock first", async () => {
    queueComparison(null);
    mocks.acquireLock.mockResolvedValue(null);

    const response = await postMatch();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: expect.any(String) });
    expect(mocks.acquireLock).toHaveBeenCalledExactlyOnceWith(live.id, older.id);
    expect(mocks.runDomainMatch).not.toHaveBeenCalled();
    expect(mocks.releaseLock).not.toHaveBeenCalled();
  });

  it("returns the same payload as GET for a fresh completed match without locking", async () => {
    queueComparison(completed);
    queueComparison(completed);

    const post = await postMatch();
    const get = await GET(new NextRequest(compareUrl), makeContext("SECURITY"));

    expect(post.status).toBe(200);
    expect(get.status).toBe(200);
    expect(await post.json()).toEqual(await get.json());
    expect(mocks.db.auditRun.findFirst).not.toHaveBeenCalled();
    expect(mocks.acquireLock).not.toHaveBeenCalled();
    expect(mocks.runDomainMatch).not.toHaveBeenCalled();
  });

  it.each([
    ["no match", null],
    ["a failed match", failed],
    ["a stale completed match", { ...completed, inputsHash: "stale" }],
    ["a completed match with unreadable pairs", { ...completed, pairs: [{ olderFindingId: "x" }] }],
  ])("matches on demand using the run's engine and model for %s", async (_name, previous) => {
    queueComparison(previous);
    queueComparison(completed);

    const response = await postMatch();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      live: { resultId: live.id },
      older: { resultId: older.id },
      match: { status: "COMPLETED", trigger: "ON_DEMAND", inProgress: false },
      groups: { fixed: [], stillThere: [], new: [] },
      sideBySide: null,
    });
    expect(mocks.db.auditRun.findFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { id: run.id, status: "COMPLETED", deletedAt: null, project: { userId, deletedAt: null } },
    }));
    expect(mocks.acquireLock).toHaveBeenCalledExactlyOnceWith(live.id, older.id);
    expect(mocks.runDomainMatch).toHaveBeenCalledExactlyOnceWith({
      auditRunId: run.id,
      newerResultId: live.id,
      olderResultId: older.id,
      trigger: "ON_DEMAND",
      engine: run.engine,
      engineModel: run.engineModel,
    });
    expect(mocks.releaseLock).toHaveBeenCalledExactlyOnceWith(live.id, older.id, "owner-token");
    expect(mocks.releaseLock.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.db.auditResult.findFirst.mock.invocationCallOrder[2]);
  });

  it("returns 200 with the reread fallback after a persisted matching failure", async () => {
    queueComparison(null);
    queueComparison(failed);
    mocks.runDomainMatch.mockResolvedValue({
      status: "FAILED", matchId: "match-1", errorCode: "TIMEOUT", errorMessage: "Timed out",
    });

    const response = await postMatch();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      match: { status: "FAILED", errorCode: "TIMEOUT", retryable: true },
      groups: null,
      sideBySide: { older: [], newer: [] },
    });
    expect(mocks.releaseLock).toHaveBeenCalledExactlyOnceWith(live.id, older.id, "owner-token");
  });

  it("releases the owner lock and returns a safe 500 when matching throws", async () => {
    queueComparison(null);
    mocks.runDomainMatch.mockRejectedValue(new Error("Internal dependency details"));

    const response = await postMatch();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal server error" });
    expect(mocks.releaseLock).toHaveBeenCalledExactlyOnceWith(live.id, older.id, "owner-token");
    expect(mocks.db.auditResult.findFirst).toHaveBeenCalledTimes(2);
  });
});

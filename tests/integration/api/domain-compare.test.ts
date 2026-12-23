import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeDomainMatchInputsHash, toDomainMatchInput } from "@/lib/audit/domain-match/inputs";
import type { FindingStatus } from "@/generated/prisma";
import type { DomainCompareResponse } from "@/lib/audit/domain-match/compare-types";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  sendQualityPrompt: vi.fn(),
  db: {
    auditResult: { findFirst: vi.fn() },
    finding: { findMany: vi.fn() },
  },
  redis: { exists: vi.fn(), get: vi.fn(), set: vi.fn(), eval: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/logger", () => ({
  log: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: (read: (tx: typeof mocks.db) => unknown) => read(mocks.db) },
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => mocks.redis }));
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: mocks.sendQualityPrompt }));

import { GET } from "@/app/api/runs/[id]/domains/[domain]/compare/[olderResultId]/route";
import {
  acquireDomainMatchLock,
  isDomainMatchLockHeld,
  releaseDomainMatchLock,
} from "@/lib/audit/domain-match-lock";

const supersededAt = new Date("2026-11-30T12:00:00Z");
const olderCreatedAt = new Date("2026-11-29T12:00:00Z");
const live = {
  id: "live",
  auditRunId: "run",
  auditPromptId: "prompt",
  createdAt: supersededAt,
  deletedAt: null,
  grade: "E",
  gradeRefined: null,
  findingsCompleteAt: supersededAt,
  auditRun: { projectId: "project" },
};
const older = { ...live, id: "old", deletedAt: supersededAt, createdAt: olderCreatedAt };

const oldFinding = {
  id: "old-finding",
  auditResultId: older.id,
  title: "Unlabeled input",
  description: "A form control has no accessible label.",
  severity: "HIGH" as const,
  reviewedSeverity: "MEDIUM" as const,
  status: "RESOLVED" as FindingStatus,
  source: "LLM" as const,
  category: "Accessibility",
  filePath: "src/input.tsx",
  lineNumber: 12,
  codeSnippet: "<input/>",
  suggestion: "Add a label.",
  acceptedRisk: null,
  acceptedRiskId: null,
  markMovedFrom: null,
  lineageStatus: null,
  createdAt: olderCreatedAt,
};
const newFinding = {
  ...oldFinding,
  id: "new-finding",
  auditResultId: live.id,
  severity: "LOW" as const,
  reviewedSeverity: null,
  status: "OPEN" as FindingStatus,
  createdAt: supersededAt,
};
const storedMatch = {
  status: "COMPLETED",
  trigger: "REAUDIT",
  errorCode: null,
  inputsHash: computeDomainMatchInputsHash([toDomainMatchInput(oldFinding)], [toDomainMatchInput(newFinding)]),
  matchedAt: supersededAt,
  marksMovedAt: supersededAt,
  pairs: [{ olderFindingId: oldFinding.id, newerFindingId: newFinding.id, reason: "Same finding" }],
};

const getCompare = (domain = "SECURITY", olderResultId = older.id) =>
  GET(
    new NextRequest(`http://localhost/api/runs/run/domains/${domain}/compare/${olderResultId}`),
    { params: Promise.resolve({ id: live.auditRunId, domain, olderResultId }) },
  );

async function getComparePayload(): Promise<DomainCompareResponse> {
  const response = await getCompare();
  expect(response.status).toBe(200);
  return response.json();
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "owner" } });
  mocks.db.auditResult.findFirst
    .mockResolvedValueOnce(live)
    .mockResolvedValueOnce({ ...older, olderMatches: [storedMatch] });
  mocks.db.finding.findMany.mockResolvedValue([oldFinding, newFinding]);
  mocks.redis.exists.mockResolvedValue(0);
  mocks.redis.get.mockResolvedValue(null);
});

// Each comparison read is two findFirst calls: the live result, then the older one.
function queueReads(...matches: (object | null)[]) {
  const findFirst = mocks.db.auditResult.findFirst.mockReset();
  for (const match of matches) {
    findFirst
      .mockResolvedValueOnce(live)
      .mockResolvedValueOnce({ ...older, olderMatches: match ? [match] : [] });
  }
}

// A PENDING row with no lock holder is read twice (see loadDomainCompare), so
// queue the same match for both reads.
function setMatch(match: object | null) {
  queueReads(match, match);
}

describe("GET domain comparison", () => {
  it("returns 401 before domain validation and database access", async () => {
    mocks.auth.mockResolvedValue(null);

    expect((await getCompare("INVALID")).status).toBe(401);
    expect(mocks.db.auditResult.findFirst).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid domain", async () => {
    expect((await getCompare("INVALID")).status).toBe(400);
    expect(mocks.db.auditResult.findFirst).not.toHaveBeenCalled();
  });

  it("returns 404 before examining children when the run belongs to another user or has no live result", async () => {
    mocks.db.auditResult.findFirst.mockReset().mockResolvedValueOnce(null);

    expect((await getCompare()).status).toBe(404);
    expect(mocks.db.auditResult.findFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: {
        auditRunId: live.auditRunId,
        auditRun: {
          status: "COMPLETED",
          deletedAt: null,
          project: { userId: "owner", deletedAt: null },
        },
        auditPrompt: { domain: "SECURITY" },
        deletedAt: null,
      },
    }));
    expect(mocks.db.finding.findMany).not.toHaveBeenCalled();
  });

  it.each(["another-run", "another-domain", "continue-run-remainder", "live"])(
    "returns 404 when the %s result is outside the domain history",
    async (olderResultId) => {
      mocks.db.auditResult.findFirst.mockReset()
        .mockResolvedValueOnce(live)
        .mockResolvedValueOnce(null);

      expect((await getCompare("SECURITY", olderResultId)).status).toBe(404);
      expect(mocks.db.auditResult.findFirst).toHaveBeenNthCalledWith(2, expect.objectContaining({
        where: {
          id: olderResultId,
          auditRunId: live.auditRunId,
          auditPromptId: live.auditPromptId,
          deletedAt: { not: null },
          OR: [{ gradeRefined: { not: null } }, { grade: { not: null } }],
        },
      }));
      expect(mocks.db.finding.findMany).not.toHaveBeenCalled();
    },
  );

  it("uses a fresh persisted match, returning tiered groups and current grades without a model call", async () => {
    const data = await getComparePayload();

    expect(data).toMatchObject({
      live: {
        resultId: live.id, grade: "B", score: 85, certified: true, supersededAt: null,
        counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1, INFO: 0 },
      },
      older: {
        resultId: older.id, grade: "C", score: 75, certified: true,
        supersededAt: supersededAt.toISOString(),
        counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 1, LOW: 0, INFO: 0 },
      },
      delta: { score: 10 },
      match: {
        status: "COMPLETED", trigger: "REAUDIT", errorCode: null,
        stale: false, inProgress: false, reauditRunning: false, retryable: false,
        matchedAt: supersededAt.toISOString(), marksMovedAt: supersededAt.toISOString(),
      },
      blocked: null,
      groups: {
        fixed: [],
        stillThere: [{
          newer: { id: newFinding.id, severity: "LOW", auditorSeverity: null },
          older: [{ id: oldFinding.id, severity: "MEDIUM", auditorSeverity: "HIGH" }],
          cameBack: true,
          severityChange: { from: "MEDIUM", to: "LOW" },
        }],
        new: [],
      },
      sideBySide: null,
    });
    expect(mocks.db.finding.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: {
        OR: [
          { auditResultId: older.id, visibleInReport: true, deletedAt: supersededAt },
          { auditResultId: live.id, visibleInReport: true, deletedAt: null },
        ],
      },
      select: expect.objectContaining({
        acceptedRisk: { where: { deletedAt: null }, select: { arId: true, title: true } },
        markMovedFrom: expect.any(Object),
      }),
    }));
    expect(mocks.sendQualityPrompt).not.toHaveBeenCalled();
  });

  it("recomputes the hash and falls back if findings change", async () => {
    mocks.db.finding.findMany.mockResolvedValue([oldFinding, { ...newFinding, title: "New title" }]);

    expect(await getComparePayload()).toMatchObject({
      groups: null,
      sideBySide: { older: [{ id: oldFinding.id }], newer: [{ id: newFinding.id }] },
      match: { status: "COMPLETED", stale: true, retryable: true },
    });
    expect(mocks.sendQualityPrompt).not.toHaveBeenCalled();
  });

  // The service recomputes a completed match whose stored pairs it cannot read,
  // so the client may retry it.
  it("ignores invalid stored pairs and offers a retry over the side-by-side fallback", async () => {
    setMatch({ ...storedMatch, pairs: [{ olderFindingId: oldFinding.id }] });

    expect(await getComparePayload()).toMatchObject({
      groups: null,
      sideBySide: { older: [{ id: oldFinding.id }], newer: [{ id: newFinding.id }] },
      match: { status: "COMPLETED", stale: false, retryable: true },
    });
  });

  it.each([
    ["FAILED", "TOO_LARGE", false],
    ["FAILED", "TIMEOUT", true],
    ["PENDING", null, true],
  ])("falls back for %s/%s with retryable=%s", async (status, errorCode, retryable) => {
    setMatch({ ...storedMatch, status, errorCode, pairs: null });

    expect(await getComparePayload()).toMatchObject({
      groups: null,
      sideBySide: { older: [{ id: oldFinding.id }], newer: [{ id: newFinding.id }] },
      match: { status, errorCode, stale: false, retryable },
    });
  });

  it("returns NONE for a pair without a persisted match", async () => {
    setMatch(null);

    expect(await getComparePayload()).toMatchObject({
      groups: null,
      sideBySide: { older: [{ id: oldFinding.id }], newer: [{ id: newFinding.id }] },
      match: { status: "NONE", trigger: null, errorCode: null, stale: false, retryable: false },
    });
  });

  it.each(["live", "old"])("blocks matching when the %s result is uncertified", async (id) => {
    mocks.db.auditResult.findFirst.mockReset()
      .mockResolvedValueOnce({ ...live, findingsCompleteAt: id === live.id ? null : supersededAt })
      .mockResolvedValueOnce({
        ...older,
        findingsCompleteAt: id === older.id ? null : supersededAt,
        olderMatches: [storedMatch],
      });

    expect(await getComparePayload()).toMatchObject({
      blocked: "NOT_CERTIFIED",
      groups: null,
      sideBySide: { older: [{ id: oldFinding.id }], newer: [{ id: newFinding.id }] },
      match: { retryable: false },
    });
  });

  it("blocks an ungraded live result and returns no score delta", async () => {
    mocks.db.auditResult.findFirst.mockReset()
      .mockResolvedValueOnce({ ...live, grade: null, findingsCompleteAt: null })
      .mockResolvedValueOnce({ ...older, olderMatches: [storedMatch] });

    expect(await getComparePayload()).toMatchObject({
      blocked: "NOT_GRADED",
      live: { grade: null, score: null },
      delta: { score: null },
      match: { retryable: false },
    });
  });

  // Refinement can grade a failed domain from its static findings alone.
  it.each(["live", "old"])("shows no grade for a failed %s result that has a refined grade", async (id) => {
    const failed = { grade: null, gradeRefined: "A", findingsCompleteAt: null };
    mocks.db.auditResult.findFirst.mockReset()
      .mockResolvedValueOnce({ ...live, ...(id === live.id ? failed : {}) })
      .mockResolvedValueOnce({ ...older, ...(id === older.id ? failed : {}), olderMatches: [storedMatch] });

    const data = await getComparePayload();
    const [failedSide, otherSide] = id === live.id ? [data.live, data.older] : [data.older, data.live];

    expect(failedSide).toMatchObject({ resultId: id, grade: null, score: null, certified: false });
    expect(otherSide.grade).not.toBeNull();
    expect(otherSide.score).not.toBeNull();
    expect(data.delta.score).toBeNull();
    expect(data.blocked).not.toBeNull();
    expect(data.groups).toBeNull();
  });

  // A POST publishes the match and then releases the lock. A GET whose snapshot
  // saw PENDING and whose lock read came after the release would offer a retry
  // for a match that already completed, so it reads the pair once more.
  it("re-reads a PENDING match with no lock holder and returns the match that committed", async () => {
    queueReads({ ...storedMatch, status: "PENDING", pairs: null }, storedMatch);

    expect(await getComparePayload()).toMatchObject({
      match: { status: "COMPLETED", inProgress: false, stale: false, retryable: false },
      groups: { stillThere: [{ newer: { id: newFinding.id } }] },
      sideBySide: null,
    });
    expect(mocks.db.auditResult.findFirst).toHaveBeenCalledTimes(4);
  });

  it("reads the pair lock and suppresses retries during matching", async () => {
    setMatch({ ...storedMatch, status: "PENDING", pairs: null });
    mocks.redis.exists.mockResolvedValue(1);

    expect(await getComparePayload()).toMatchObject({
      match: { inProgress: true, reauditRunning: false, retryable: false },
    });
    expect(mocks.redis.exists).toHaveBeenCalledWith("domain-match:live:old");
  });

  it.each([
    ["SECURITY", true],
    ["PERFORMANCE", false],
  ])("reads a re-audit on %s as project-wide with inProgress=%s", async (domain, inProgress) => {
    setMatch({ ...storedMatch, status: "PENDING", pairs: null });
    mocks.redis.get.mockResolvedValue(JSON.stringify({ domain, startedAt: Date.now() }));

    expect(await getComparePayload()).toMatchObject({
      match: { inProgress, reauditRunning: true, retryable: false },
    });
    expect(mocks.redis.get).toHaveBeenCalledWith("audit-one:lock:project");
  });

  it.each([
    ["FALSE_POSITIVE", true],
    ["OPEN", false],
  ] as const)("includes matching mark origins for status %s when expected", async (status, visible) => {
    mocks.db.finding.findMany.mockResolvedValue([
      oldFinding,
      {
        ...newFinding, status,
        markMovedFrom: {
          id: "source-finding", title: "Before", status: "FALSE_POSITIVE", acceptedRiskId: null,
          auditResult: { createdAt: olderCreatedAt },
        },
      },
    ]);

    const data = await getComparePayload();

    expect(data.groups?.stillThere[0].newer.markMovedFrom).toEqual(visible ? {
      id: "source-finding", title: "Before", status: "FALSE_POSITIVE",
      resultCreatedAt: olderCreatedAt.toISOString(),
    } : null);
    expect(data.match.stale).toBe(false);
    expect(data.live.grade).toBe(visible ? "A" : "B");
  });
});

describe("domain match lock", () => {
  it("sets a unique owner token with NX and a five-minute TTL", async () => {
    mocks.redis.set.mockResolvedValueOnce("OK").mockResolvedValueOnce(null).mockResolvedValueOnce("OK");

    const first = await acquireDomainMatchLock("new", "old");
    expect(first).toEqual(expect.any(String));
    expect(mocks.redis.set).toHaveBeenNthCalledWith(1, "domain-match:new:old", first, "PX", 300_000, "NX");
    await expect(acquireDomainMatchLock("new", "old")).resolves.toBeNull();
    expect(await acquireDomainMatchLock("new", "old")).not.toBe(first);
  });

  // Like the re-check and audit-one locks, the pair lock fails open: a Redis
  // outage must not turn the read-only comparison into a 500.
  it("fails open when Redis is unavailable", async () => {
    mocks.redis.set.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    mocks.redis.exists.mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(acquireDomainMatchLock("new", "old")).resolves.toEqual(expect.any(String));
    await expect(isDomainMatchLockHeld("new", "old")).resolves.toBe(false);
    expect(await getComparePayload()).toMatchObject({
      match: { status: "COMPLETED", inProgress: false, retryable: false },
    });
  });

  it("checks lock existence and releases by comparing the owner token in Lua", async () => {
    mocks.redis.exists.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    await expect(isDomainMatchLockHeld("new", "old")).resolves.toBe(true);
    await expect(isDomainMatchLockHeld("new", "old")).resolves.toBe(false);
    await releaseDomainMatchLock("new", "old", "owner-token");

    expect(mocks.redis.eval).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/GET.*== ARGV\[1\][\s\S]*DEL/),
      1,
      "domain-match:new:old",
      "owner-token",
    );
  });
});

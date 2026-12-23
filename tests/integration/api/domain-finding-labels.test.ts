import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeDomainMatchInputsHash, toDomainMatchInput } from "@/lib/audit/domain-match/inputs";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  db: {
    auditResult: { findFirst: vi.fn(), findMany: vi.fn() },
    finding: { findMany: vi.fn() },
    domainResultMatch: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/logger", () => ({ log: { error: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (read: (tx: typeof mocks.db) => unknown) => read(mocks.db),
  },
}));

import { GET } from "@/app/api/runs/[id]/domains/[domain]/finding-labels/route";

const live = {
  id: "live",
  auditRunId: "run",
  auditPromptId: "prompt",
  createdAt: new Date("2026-12-01T12:00:00Z"),
  deletedAt: null,
  grade: "C",
  gradeRefined: null,
  findingsCompleteAt: new Date("2026-12-01T12:01:00Z"),
};

const previous = {
  ...live,
  id: "previous",
  createdAt: new Date("2026-11-29T12:00:00Z"),
  deletedAt: live.createdAt,
  findingsCompleteAt: new Date("2026-11-29T12:01:00Z"),
};

const first = {
  ...live,
  id: "first",
  createdAt: new Date("2026-11-24T12:00:00Z"),
  deletedAt: previous.createdAt,
  findingsCompleteAt: new Date("2026-11-24T12:01:00Z"),
};

function finding(id: string, auditResultId: string, title: string) {
  return {
    id,
    auditResultId,
    title,
    severity: "MEDIUM" as const,
    reviewedSeverity: null,
    category: null,
    filePath: "src/app.ts",
    lineNumber: 12,
    description: `${title} description`,
  };
}

const FINDINGS = [
  finding("f-kept", live.id, "Missing label"),
  finding("f-new", live.id, "Low contrast"),
  finding("p-kept", previous.id, "Missing label"),
  finding("a-kept", first.id, "Missing label"),
];

function inputsHash(olderId: string, newerId: string): string {
  const of = (resultId: string) =>
    FINDINGS.filter(({ auditResultId }) => auditResultId === resultId).map(toDomainMatchInput);
  return computeDomainMatchInputsHash(of(olderId), of(newerId));
}

function match(olderResultId: string, newerResultId: string, pairs: [string, string][]) {
  return {
    olderResultId,
    newerResultId,
    status: "COMPLETED",
    inputsHash: inputsHash(olderResultId, newerResultId),
    pairs: pairs.map(([olderFindingId, newerFindingId]) => ({
      olderFindingId,
      newerFindingId,
      reason: "same issue",
    })),
  };
}

const LATEST_MATCH = match(previous.id, live.id, [["p-kept", "f-kept"]]);
const FIRST_MATCH = match(first.id, previous.id, [["a-kept", "p-kept"]]);

function getLabels(domain = "ACCESSIBILITY") {
  const params = Promise.resolve({ id: "run", domain });
  return GET(new NextRequest(`http://localhost/api/runs/run/domains/${domain}/finding-labels`), {
    params,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "owner" } });
  mocks.db.auditResult.findFirst.mockResolvedValue(live);
  mocks.db.auditResult.findMany.mockResolvedValue([previous, first]);
  mocks.db.finding.findMany.mockResolvedValue(FINDINGS);
  mocks.db.domainResultMatch.findMany.mockResolvedValue([LATEST_MATCH, FIRST_MATCH]);
});

describe("GET domain finding labels", () => {
  it("requires authentication before validating the domain or querying", async () => {
    mocks.auth.mockResolvedValue(null);

    expect((await getLabels("INVALID")).status).toBe(401);
    expect(mocks.db.auditResult.findFirst).not.toHaveBeenCalled();
  });

  it("rejects an invalid domain before querying", async () => {
    expect((await getLabels("INVALID")).status).toBe(400);
    expect(mocks.db.auditResult.findFirst).not.toHaveBeenCalled();
  });

  it("returns 404 when the user has no live result for the domain", async () => {
    mocks.db.auditResult.findFirst.mockResolvedValue(null);

    expect((await getLabels()).status).toBe(404);
    expect(mocks.db.auditResult.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          auditRunId: "run",
          auditRun: {
            status: "COMPLETED",
            deletedAt: null,
            project: { userId: "owner", deletedAt: null },
          },
          deletedAt: null,
          auditPrompt: { domain: "ACCESSIBILITY" },
        },
      })
    );
  });

  it("labels nothing on a domain that was never re-audited", async () => {
    mocks.db.auditResult.findMany.mockResolvedValue([]);

    const response = await getLabels();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ labels: {} });
    expect(mocks.db.domainResultMatch.findMany).not.toHaveBeenCalled();
  });

  it("labels each visible live finding from the chain of neighbour matches", async () => {
    const response = await getLabels();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      labels: {
        "f-kept": { kind: "STILL_THERE", since: first.createdAt.toISOString(), orEarlier: false },
        "f-new": { kind: "NEW" },
      },
    });
    expect(mocks.db.auditResult.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { deletedAt: "desc" }, take: 21 })
    );
    expect(mocks.db.finding.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { auditResultId: live.id, visibleInReport: true, deletedAt: null },
            { auditResultId: previous.id, visibleInReport: true, deletedAt: previous.deletedAt },
            { auditResultId: first.id, visibleInReport: true, deletedAt: first.deletedAt },
          ],
        },
      })
    );
    expect(mocks.db.domainResultMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          auditRunId: "run",
          OR: [
            { olderResultId: previous.id, newerResultId: live.id },
            { olderResultId: first.id, newerResultId: previous.id },
          ],
        },
      })
    );
  });

  it.each([
    ["is still pending", { ...LATEST_MATCH, status: "PENDING", pairs: null }],
    ["failed", { ...LATEST_MATCH, status: "FAILED", pairs: null }],
    ["is stale", { ...LATEST_MATCH, inputsHash: "changed" }],
    ["has unreadable pairs", { ...LATEST_MATCH, pairs: [{ olderFindingId: "p-kept" }] }],
  ])("labels nothing when the match with the replaced result %s", async (_case, latest) => {
    mocks.db.domainResultMatch.findMany.mockResolvedValue([latest, FIRST_MATCH]);

    expect(await (await getLabels()).json()).toEqual({ labels: {} });
  });

  it("labels nothing when the replaced result was never certified", async () => {
    mocks.db.auditResult.findMany.mockResolvedValue([
      { ...previous, findingsCompleteAt: null },
      first,
    ]);

    expect(await (await getLabels()).json()).toEqual({ labels: {} });
  });

  it("says or earlier when an older match in the chain failed", async () => {
    mocks.db.domainResultMatch.findMany.mockResolvedValue([
      LATEST_MATCH,
      { ...FIRST_MATCH, status: "FAILED", pairs: null },
    ]);

    expect(await (await getLabels()).json()).toEqual({
      labels: {
        "f-kept": { kind: "STILL_THERE", since: previous.createdAt.toISOString(), orEarlier: true },
        "f-new": { kind: "NEW" },
      },
    });
  });

  it("says or earlier when the chain reaches the last result it reads of a longer history", async () => {
    // 21 replaced results: the loader reads 20, and the 21st says the history goes on.
    const replaced = Array.from({ length: 21 }, (_, index) => ({
      ...first,
      id: `r${index}`,
      createdAt: new Date(Date.UTC(2026, 10, 28 - index, 12)),
      deletedAt: new Date(Date.UTC(2026, 10, 29 - index, 12)),
    }));
    const results = [live, ...replaced.slice(0, 20)];
    const findings = results.map((result, index) => finding(`x${index}`, result.id, "Missing label"));
    mocks.db.auditResult.findMany.mockResolvedValue(replaced);
    mocks.db.finding.findMany.mockResolvedValue(findings);
    mocks.db.domainResultMatch.findMany.mockResolvedValue(
      results.slice(1).map((older, index) => ({
        olderResultId: older.id,
        newerResultId: results[index].id,
        status: "COMPLETED",
        inputsHash: computeDomainMatchInputsHash(
          [toDomainMatchInput(findings[index + 1])],
          [toDomainMatchInput(findings[index])]
        ),
        pairs: [{ olderFindingId: `x${index + 1}`, newerFindingId: `x${index}`, reason: "same issue" }],
      }))
    );

    const body = await (await getLabels()).json();

    expect(body.labels).toEqual({
      x0: { kind: "STILL_THERE", since: replaced[19].createdAt.toISOString(), orEarlier: true },
    });
    const matchWhere = mocks.db.domainResultMatch.findMany.mock.calls[0][0].where;
    expect(matchWhere.OR).toHaveLength(20);
  });
});

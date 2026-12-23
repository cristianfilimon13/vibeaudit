import { beforeEach, describe, expect, it, vi } from "vitest";
import { FindingStatus } from "@/generated/prisma";

const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockFindingUpdateMany = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

interface MockFindingDelegate {
  groupBy: (...args: unknown[]) => unknown;
  updateMany: (...args: unknown[]) => unknown;
}

interface MockTransactionClient {
  finding: MockFindingDelegate;
}

vi.mock("@/lib/prisma", () => {
  const tx: MockTransactionClient = {
    finding: {
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
      updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
    },
  };

  return {
    prisma: {
      finding: tx.finding,
      $transaction: (callback: (client: MockTransactionClient) => unknown) =>
        mockTransaction(callback),
    },
  };
});

import {
  applyVerificationResults,
  getFindingStatusSummary,
  markVisibleOpenFindingsResolved,
} from "@/lib/findings/bulk-actions";

beforeEach(() => {
  vi.clearAllMocks();
  mockTransaction.mockImplementation((callback: (client: MockTransactionClient) => unknown) =>
    callback({
      finding: {
        groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
        updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
      },
    })
  );
  mockFindingGroupBy.mockResolvedValue([]);
  mockFindingUpdateMany.mockResolvedValue({ count: 1 });
});

describe("bulk finding actions", () => {
  it("returns visible status summary with zero-filled statuses", async () => {
    mockFindingGroupBy.mockResolvedValue([
      { status: FindingStatus.OPEN, _count: { _all: 2 } },
      { status: FindingStatus.RESOLVED, _count: { _all: 3 } },
      { status: FindingStatus.FIXED, _count: { _all: 1 } },
    ]);

    const summary = await getFindingStatusSummary("run-1");

    expect(mockFindingGroupBy).toHaveBeenCalledWith({
      by: ["status"],
      where: {
        auditResult: { auditRunId: "run-1" },
        visibleInReport: true,
        deletedAt: null,
      },
      _count: { _all: true },
    });
    expect(summary.visibleByStatus).toMatchObject({
      OPEN: 2,
      RESOLVED: 3,
      FIXED: 1,
      ACCEPTED_RISK: 0,
      FALSE_POSITIVE: 0,
    });
    expect(summary.eligible).toEqual({
      markAllAsResolved: 2,
      recheckResolved: 3,
    });
  });

  it("marks only visible open findings as resolved", async () => {
    const now = new Date("2026-05-29T00:00:00.000Z");
    mockFindingUpdateMany.mockResolvedValue({ count: 4 });
    mockFindingGroupBy.mockResolvedValue([
      { status: FindingStatus.RESOLVED, _count: { _all: 4 } },
    ]);

    const result = await markVisibleOpenFindingsResolved("run-1", now);

    expect(mockFindingUpdateMany).toHaveBeenCalledWith({
      where: {
        status: FindingStatus.OPEN,
        visibleInReport: true,
        deletedAt: null,
        auditResult: { auditRunId: "run-1" },
      },
      data: {
        status: FindingStatus.RESOLVED,
        acceptedRiskId: null,
        markMovedFromId: null,
        resolvedAt: now,
      },
    });
    expect(result.updated).toBe(4);
    expect(result.summary.eligible.recheckResolved).toBe(4);
  });

  // The re-check lock can be lost while the verdicts are written. Throwing out of
  // the transaction rolls every update back.
  it.each([
    ["the status updates", () => mockFindingUpdateMany],
    ["the final summary", () => mockFindingGroupBy],
  ])("throws out of the transaction when the signal aborts during %s", async (_step, mockOf) => {
    const controller = new AbortController();
    const reason = new Error("lock lost");
    mockOf().mockImplementationOnce(async () => {
      controller.abort(reason);
      return mockOf() === mockFindingUpdateMany ? { count: 1 } : [];
    });
    let callbackError: unknown;
    mockTransaction.mockImplementationOnce(
      async (callback: (client: MockTransactionClient) => Promise<unknown>) => {
        try {
          return await callback({
            finding: {
              groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
              updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
            },
          });
        } catch (error) {
          callbackError = error;
          throw error;
        }
      }
    );

    await expect(
      applyVerificationResults({
        runId: "run-1",
        findings: [{ id: "fixed" }],
        trigger: "manual_recheck",
        results: [
          { findingId: "fixed", verdict: "FIXED", confidence: "HIGH", reasoning: "fixed", evidence: null },
        ],
        signal: controller.signal,
      })
    ).rejects.toBe(reason);
    expect(mockFindingUpdateMany).toHaveBeenCalled();
    expect(callbackError).toBe(reason);
  });

  it("applies verification verdicts and skips rows outside the expected status", async () => {
    const now = new Date("2026-05-29T01:00:00.000Z");
    mockFindingUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const result = await applyVerificationResults({
      runId: "run-1",
      findings: [{ id: "fixed" }, { id: "still" }, { id: "partial" }, { id: "changed" }],
      expectedStatus: FindingStatus.RESOLVED,
      trigger: "manual_recheck",
      now,
      results: [
        { findingId: "fixed", verdict: "FIXED", confidence: "HIGH", reasoning: "fixed", evidence: { file: "a.ts", quote: "ok" } },
        {
          findingId: "still",
          verdict: "STILL_PRESENT",
          confidence: "HIGH",
          reasoning: "still",
          evidence: null,
        },
        {
          findingId: "partial",
          verdict: "PARTIALLY_FIXED",
          confidence: "MEDIUM",
          reasoning: "partial",
          evidence: null,
        },
      ],
    });

    expect(result).toMatchObject({
      checked: 4,
      verified: 1,
      regressed: 1,
      partial: 1,
      skipped: 1,
    });
    expect(mockFindingUpdateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: "fixed",
        deletedAt: null,
        auditResult: { auditRunId: "run-1" },
        status: FindingStatus.RESOLVED,
      },
      data: expect.objectContaining({
        status: FindingStatus.FIXED,
        acceptedRiskId: null,
        markMovedFromId: null,
        resolvedAt: now,
      }),
    });
    expect(mockFindingUpdateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: "still",
        deletedAt: null,
        auditResult: { auditRunId: "run-1" },
        status: FindingStatus.RESOLVED,
      },
      data: expect.objectContaining({
        status: FindingStatus.OPEN,
        acceptedRiskId: null,
        markMovedFromId: null,
        resolvedAt: null,
      }),
    });
  });

  it("guards the FIXED lock on explicit one-off re-check (no expectedStatus)", async () => {
    const now = new Date("2026-05-29T02:00:00.000Z");
    mockFindingUpdateMany.mockResolvedValue({ count: 1 });

    const result = await applyVerificationResults({
      runId: "run-1",
      findings: [{ id: "explicit" }],
      trigger: "manual_recheck",
      now,
      results: [
        { findingId: "explicit", verdict: "FIXED", confidence: "HIGH", reasoning: "ok", evidence: { file: "a.ts", quote: "ok" } },
      ],
    });

    expect(result.verified).toBe(1);
    // No expectedStatus => one-off path must still refuse to touch FIXED rows.
    expect(mockFindingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "explicit",
        deletedAt: null,
        auditResult: { auditRunId: "run-1" },
        status: { not: FindingStatus.FIXED },
      },
      data: expect.objectContaining({
        status: FindingStatus.FIXED,
        acceptedRiskId: null,
        resolvedAt: now,
      }),
    });
  });

  // The status a row holds when the verdict is written. `updateMany` matches the
  // filter against it, like Postgres would.
  function matchesStatus(filter: unknown, status: FindingStatus): boolean {
    if (typeof filter === "string") return filter === status;
    if (filter && typeof filter === "object" && "not" in filter) {
      return (filter as { not: FindingStatus }).not !== status;
    }
    return true;
  }

  it("a per-finding expected status keeps a mark set while the re-check ran", async () => {
    // Read OPEN at fetch; the user accepted the risk before the verdict landed.
    const live: Record<string, FindingStatus> = { marked: FindingStatus.ACCEPTED_RISK };
    mockFindingUpdateMany.mockImplementation(
      async ({ where }: { where: { id: string; status: unknown } }) => ({
        count: matchesStatus(where.status, live[where.id]) ? 1 : 0,
      })
    );

    const result = await applyVerificationResults({
      runId: "run-1",
      findings: [{ id: "marked", expectedStatus: FindingStatus.OPEN }],
      trigger: "manual_recheck",
      results: [
        { findingId: "marked", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "still", evidence: null },
      ],
    });

    expect(result).toMatchObject({ checked: 1, regressed: 0, skipped: 1 });
    expect(mockFindingUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockFindingUpdateMany.mock.calls[0][0].where).toEqual({
      id: "marked",
      deletedAt: null,
      auditResult: { auditRunId: "run-1" },
      status: FindingStatus.OPEN,
    });
    expect(live.marked).toBe(FindingStatus.ACCEPTED_RISK);
  });

  it("each finding is guarded by its own expected status", async () => {
    await applyVerificationResults({
      runId: "run-1",
      findings: [
        { id: "open", expectedStatus: FindingStatus.OPEN },
        { id: "resolved", expectedStatus: FindingStatus.RESOLVED },
      ],
      trigger: "manual_recheck",
      results: [
        { findingId: "open", verdict: "FIXED", confidence: "HIGH", reasoning: "ok", evidence: { file: "a.ts", quote: "ok" } },
        { findingId: "resolved", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "no", evidence: null },
      ],
    });

    const statusOf = (id: string) =>
      mockFindingUpdateMany.mock.calls.find((c) => c[0].where.id === id)![0].where.status;
    expect(statusOf("open")).toBe(FindingStatus.OPEN);
    expect(statusOf("resolved")).toBe(FindingStatus.RESOLVED);
  });

  it("never writes a finding whose expected status is FIXED", async () => {
    const result = await applyVerificationResults({
      runId: "run-1",
      findings: [{ id: "locked", expectedStatus: FindingStatus.FIXED }],
      trigger: "manual_recheck",
      results: [
        { findingId: "locked", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "no", evidence: null },
      ],
    });

    expect(result).toMatchObject({ checked: 1, regressed: 0, skipped: 1 });
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  it("treats missing verification results as still present", async () => {
    mockFindingUpdateMany.mockResolvedValue({ count: 1 });

    const result = await applyVerificationResults({
      runId: "run-1",
      findings: [{ id: "missing" }],
      expectedStatus: FindingStatus.RESOLVED,
      trigger: "manual_recheck",
      results: [],
    });

    expect(result.regressed).toBe(1);
    expect(mockFindingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: FindingStatus.OPEN,
          acceptedRiskId: null,
          resolvedAt: null,
        }),
      })
    );
  });

  // A check that crashed verified nothing: the status must not move.
  it("keeps the status of a finding whose re-check failed, and counts it as failed", async () => {
    const now = new Date("2026-11-30T10:00:00.000Z");
    const reasoning = "Automated re-verification failed. Cause: no result after 6 turn(s)";
    mockFindingUpdateMany.mockResolvedValue({ count: 1 });

    const result = await applyVerificationResults({
      runId: "run-1",
      findings: [{ id: "crashed", sourceMetadata: { pathStatus: "ok" } }],
      expectedStatus: FindingStatus.RESOLVED,
      trigger: "manual_recheck",
      now,
      results: [
        { findingId: "crashed", verdict: "STILL_PRESENT", confidence: "LOW", reasoning, evidence: null, failed: true },
      ],
    });

    expect(result).toMatchObject({ checked: 1, verified: 0, regressed: 0, partial: 0, skipped: 0, failed: 1 });
    expect(mockFindingUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockFindingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "crashed",
        deletedAt: null,
        auditResult: { auditRunId: "run-1" },
        status: FindingStatus.RESOLVED,
      },
      // Exact: no status, no resolvedAt, no acceptedRiskId.
      data: {
        sourceMetadata: {
          pathStatus: "ok",
          recheck: {
            verdict: "STILL_PRESENT",
            evidence: null,
            reasoning,
            note: false,
            at: now.toISOString(),
            trigger: "manual_recheck",
            failed: true,
          },
        },
      },
    });
  });

  it("guards the FIXED lock on a failed one-off re-check, and counts the locked row as skipped", async () => {
    mockFindingUpdateMany.mockResolvedValue({ count: 0 });

    const result = await applyVerificationResults({
      runId: "run-1",
      findings: [{ id: "crashed" }],
      trigger: "manual_recheck",
      results: [
        { findingId: "crashed", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "x", evidence: null, failed: true },
      ],
    });

    expect(result).toMatchObject({ failed: 0, regressed: 0, skipped: 1 });
    expect(mockFindingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { not: FindingStatus.FIXED } }),
      })
    );
  });

  it("redacts secrets in the recheck evidence quote before persisting", async () => {
    const now = new Date("2026-06-14T10:00:00.000Z");
    mockFindingUpdateMany.mockResolvedValue({ count: 1 });
    // The model cites code read verbatim from disk (un-redacted). A STILL_PRESENT
    // verdict on a hardcoded-secret finding quotes the offending line — the secret
    // itself. It must never reach sourceMetadata: secrets are never stored in cleartext.
    const evidence = {
      file: "src/config.ts",
      line: 7,
      quote: 'const apiKey = "sk-live-SUPERSECRETVALUE123";',
    };

    await applyVerificationResults({
      runId: "run-1",
      findings: [{ id: "leaky" }],
      trigger: "manual_recheck",
      now,
      results: [
        { findingId: "leaky", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "still there", evidence },
      ],
    });

    const persisted = (
      mockFindingUpdateMany.mock.calls[0][0] as {
        data: { sourceMetadata: { recheck: { evidence: { file: string; line?: number; quote: string } } } };
      }
    ).data.sourceMetadata.recheck.evidence;

    expect(persisted.quote).not.toContain("SUPERSECRETVALUE123");
    expect(persisted.quote).toContain("sk-***REDACTED***");
    // Path + line are navigation aids, not secrets — preserved verbatim.
    expect(persisted.file).toBe("src/config.ts");
    expect(persisted.line).toBe(7);
  });

  it("persists the recheck blob: evidence + note=false on FIXED, note=true otherwise", async () => {
    const now = new Date("2026-06-13T10:00:00.000Z");
    mockFindingUpdateMany.mockResolvedValue({ count: 1 });
    const evidence = { file: "src/app/api/runs/route.ts", line: 42, quote: "if (!isAllowedHost(host))" };

    await applyVerificationResults({
      runId: "run-1",
      findings: [
        { id: "fixed", sourceMetadata: { redactedFields: { description: "[REDACTED]" } } },
        { id: "still" },
      ],
      trigger: "manual_recheck",
      now,
      results: [
        { findingId: "fixed", verdict: "FIXED", confidence: "HIGH", reasoning: "ok", evidence },
        { findingId: "still", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "nope", evidence: null },
      ],
    });

    // FIXED: evidence persisted, note=false, redactedFields preserved.
    expect(mockFindingUpdateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      data: expect.objectContaining({
        sourceMetadata: {
          redactedFields: { description: "[REDACTED]" },
          recheck: { verdict: "FIXED", evidence, reasoning: "ok", note: false, at: now.toISOString(), trigger: "manual_recheck" },
        },
      }),
    }));
    // STILL_PRESENT: note=true (honest cross-file note applies), no evidence.
    expect(mockFindingUpdateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      data: expect.objectContaining({
        sourceMetadata: {
          recheck: { verdict: "STILL_PRESENT", evidence: null, reasoning: "nope", note: true, at: now.toISOString(), trigger: "manual_recheck" },
        },
      }),
    }));
  });
});

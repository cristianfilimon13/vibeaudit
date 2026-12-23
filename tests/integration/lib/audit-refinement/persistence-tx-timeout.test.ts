// Refinement must survive a run with a realistic number of findings.
//
// An internal reference run (150 findings across 16 domains) died here:
//
//   Invalid `tx.finding.update()` invocation in
//   src/lib/audit/refinement/persistence.ts:50
//   Transaction API error: A batch query cannot be executed on an expired
//   transaction. The timeout for this transaction was 5000 ms, however 5948 ms
//   passed since the start of the transaction.
//
// `persistRefinement` does all of its work inside one interactive Prisma
// transaction and never passed transaction options, so it inherited Prisma's
// 5s default. The chunking added at FINDING_UPDATE_CHUNK_SIZE limits how many
// updates are in flight at once — it does not reduce the total number of
// round-trips, so it cannot keep a large run under the deadline. The whole run
// then fell back to raw findings: grades unrefined, nothing deduped, nothing
// reviewed. The audit "completed" while silently serving unrefined output.
//
// The transaction has to stay one transaction (refinement state is all-or-
// nothing across findings, results and the run row), so the fix is the
// deadline, not the atomicity — same call the erasure path already makes.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockTransaction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));

import { persistRefinement } from "@/lib/audit/refinement";
import {
  buildContext,
  buildFinding,
  buildResult,
} from "../../../unit/lib/audit-refinement/test-helpers";

/** Prisma's own default when `$transaction` is called with no options. */
const PRISMA_DEFAULT_TX_TIMEOUT_MS = 5_000;

// Derived from the failure, not invented: 5948 ms elapsed over the ~171
// sequential round-trips a 150-finding / 16-result run issues (150 finding
// updates + 16 result updates + the surrounding reads and writes).
const ROUND_TRIP_MS = 35;

const REFERENCE_FINDING_COUNT = 150;
const REFERENCE_RESULT_COUNT = 16;

/**
 * A `$transaction` stand-in that enforces a deadline the way the real one does:
 * every query advances a simulated clock, and the first query that lands past
 * the deadline throws Prisma's own error. The deadline is whatever the caller
 * passed — falling back to Prisma's 5s default when the caller passed nothing,
 * which is the behavior under test.
 *
 * Simulated rather than real elapsed time so the test stays instant and can't
 * flake on a loaded machine.
 */
function installDeadlineTransaction() {
  let elapsedMs = 0;
  let deadlineMs = PRISMA_DEFAULT_TX_TIMEOUT_MS;
  let observedOptions: { timeout?: number; maxWait?: number } | undefined;

  async function roundTrip<T>(value: T): Promise<T> {
    elapsedMs += ROUND_TRIP_MS;
    if (elapsedMs > deadlineMs) {
      throw new Error(
        "Transaction API error: A batch query cannot be executed on an expired " +
          `transaction. The timeout for this transaction was ${deadlineMs} ms, ` +
          `however ${elapsedMs} ms passed since the start of the transaction.`
      );
    }
    return value;
  }

  const tx = {
    finding: {
      update: () => roundTrip({}),
      findMany: () => roundTrip([] as unknown[]),
      groupBy: () => roundTrip([] as unknown[]),
    },
    auditResult: {
      update: () => roundTrip({}),
      findMany: () =>
        roundTrip([
          {
            id: "result-0",
            grade: "B",
            gradeRefined: "B",
            findingsCompleteAt: null,
            createdAt: new Date("2026-06-11T00:00:00Z"),
            auditPrompt: { domain: "SECURITY" },
          },
        ]),
    },
    auditRun: {
      findUnique: () => roundTrip({ phasePlan: null }),
      updateMany: () => roundTrip({ count: 1 }),
    },
    auditRefinementRun: {
      findUnique: () => roundTrip(null),
      upsert: () => roundTrip({}),
    },
  };

  mockTransaction.mockImplementation(
    async (
      callback: (tx: unknown) => Promise<unknown>,
      options?: { timeout?: number; maxWait?: number }
    ) => {
      observedOptions = options;
      elapsedMs = 0;
      deadlineMs = options?.timeout ?? PRISMA_DEFAULT_TX_TIMEOUT_MS;
      return callback(tx);
    }
  );

  return {
    options: () => observedOptions,
    elapsedMs: () => elapsedMs,
  };
}

function referenceSizedContext() {
  return buildContext({
    findings: Array.from({ length: REFERENCE_FINDING_COUNT }, (_, i) =>
      buildFinding({ id: `finding-${i}`, auditResultId: `result-${i % REFERENCE_RESULT_COUNT}` })
    ),
    results: Array.from({ length: REFERENCE_RESULT_COUNT }, (_, i) =>
      buildResult({ auditResultId: `result-${i}` })
    ),
  });
}

describe("persistRefinement — interactive transaction deadline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("persists a 150-finding run without expiring the transaction", async () => {
    installDeadlineTransaction();

    await expect(
      persistRefinement("run-1", { context: referenceSizedContext(), outcomes: [] }, "COMPLETED")
    ).resolves.toBeUndefined();
  });

  it("asks for a deadline instead of inheriting Prisma's 5s default", async () => {
    const clock = installDeadlineTransaction();

    await persistRefinement(
      "run-1",
      { context: referenceSizedContext(), outcomes: [] },
      "COMPLETED"
    );

    // The point is the explicit request, not the exact number: without it the
    // ceiling silently becomes 5s again the next time this file is touched.
    expect(clock.options()?.timeout).toBeGreaterThan(PRISMA_DEFAULT_TX_TIMEOUT_MS);
    // The work this run actually does must fit inside the deadline asked for,
    // with room to spare — a deadline that only just covers today's run is a
    // deadline that breaks on the next slightly bigger one.
    expect(clock.options()?.timeout).toBeGreaterThan(clock.elapsedMs() * 2);
  });

  it("still fails loudly when the work genuinely outgrows the deadline", async () => {
    // The fix must not become a way to never see this again: a run far past the
    // deadline must still surface the error rather than silently truncate.
    const clock = installDeadlineTransaction();
    const context = buildContext({
      findings: Array.from({ length: 20_000 }, (_, i) =>
        buildFinding({ id: `finding-${i}`, auditResultId: "result-0" })
      ),
      results: [buildResult({ auditResultId: "result-0" })],
    });

    await expect(
      persistRefinement("run-1", { context, outcomes: [] }, "COMPLETED")
    ).rejects.toThrow(/expired transaction/);
    expect(clock.elapsedMs()).toBeGreaterThan(PRISMA_DEFAULT_TX_TIMEOUT_MS);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const updateMany = vi.hoisted(() => vi.fn());
const findUnique = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      updateMany: (...args: unknown[]) => updateMany(...args),
      findUnique: (...args: unknown[]) => findUnique(...args),
    },
  },
}));

const logWarn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), warn: logWarn, debug: vi.fn() },
}));

import {
  transitionRun,
  updateAuditRunCanonicalFields,
  updateAuditRunIfActive,
} from "@/lib/audit/run-transitions";
import { RUN_TRANSITIONS } from "@/lib/audit/run-statuses";

const CTX = { worker: "TEST" };

describe("transitionRun", () => {
  beforeEach(() => vi.clearAllMocks());

  it("applies a valid edge (PENDING→RUNNING): updateMany guarded on the valid-from set, status written, returns true", async () => {
    updateMany.mockResolvedValue({ count: 1 });

    const applied = await transitionRun("run-1", "RUNNING", CTX, {
      errorMessage: null,
    });

    expect(applied).toBe(true);
    const arg = updateMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      id: "run-1",
      status: { in: [...RUN_TRANSITIONS.RUNNING] },
    });
    expect(arg.data).toEqual({ errorMessage: null, status: "RUNNING" });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("rejects an illegal/lost-race edge (0 rows): returns false and logs runId, to, current status", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    findUnique.mockResolvedValue({ status: "COMPLETED" });

    const applied = await transitionRun("run-1", "RUNNING", CTX);

    expect(applied).toBe(false);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: "run-1" },
      select: { status: true },
    });
    expect(logWarn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        auditRunId: "run-1",
        to: "RUNNING",
        currentStatus: "COMPLETED",
      })
    );
  });

  it("never lets a caller-supplied status override the target (status applied last)", async () => {
    updateMany.mockResolvedValue({ count: 1 });

    await transitionRun("run-1", "FAILED", CTX, {
      // a stray status in data must not win over `to`
      status: "COMPLETED",
      failedPhase: "AUDIT",
    } as never);

    expect(updateMany.mock.calls[0][0].data.status).toBe("FAILED");
  });

  it("guards CANCELED on every active status (closes the cancel race)", async () => {
    updateMany.mockResolvedValue({ count: 1 });

    await transitionRun("run-1", "CANCELED", CTX, { canceledBy: "u1" });

    expect(updateMany.mock.calls[0][0].where.status.in).toEqual(
      expect.arrayContaining([
        "PREPARING_CLONE",
        "PENDING",
        "RUNNING",
        "PARSING",
        "REFINING",
        "RECONCILING",
      ])
    );
    // a terminal source must NOT be a valid cancel origin
    expect(updateMany.mock.calls[0][0].where.status.in).not.toContain("COMPLETED");
  });
});

describe("updateAuditRunIfActive", () => {
  beforeEach(() => vi.clearAllMocks());

  it("refuses every terminal status (COMPLETED included)", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    const applied = await updateAuditRunIfActive("run-1", { status: "PARSING" }, CTX);
    expect(applied).toBe(false);
    const where = updateMany.mock.calls[0][0].where;
    expect(where.status.notIn).toEqual(
      expect.arrayContaining(["COMPLETED", "FAILED", "CANCELED"])
    );
  });
});

describe("updateAuditRunCanonicalFields", () => {
  beforeEach(() => vi.clearAllMocks());

  it("permits COMPLETED rows but still refuses CANCELED / FAILED", async () => {
    updateMany.mockResolvedValue({ count: 1 });
    await updateAuditRunCanonicalFields(
      "run-1",
      { overallGradeRefined: "E", overallCleanupEffort: "S", status: "COMPLETED" },
      CTX
    );
    const where = updateMany.mock.calls[0][0].where;
    // CANCELED + FAILED are excluded so a concurrent cancel/fail is never clobbered…
    expect(where.status.notIn).toEqual(
      expect.arrayContaining(["CANCELED", "FAILED"])
    );
    // …but COMPLETED is NOT excluded, so a scoped rescan can persist on a done run.
    expect(where.status.notIn).not.toContain("COMPLETED");
  });

  it("returns true when the write applied", async () => {
    updateMany.mockResolvedValue({ count: 1 });
    await expect(
      updateAuditRunCanonicalFields("run-1", { overallGradeRefined: "B" }, CTX)
    ).resolves.toBe(true);
  });

  it("returns false (skips) when the row is already canceled/failed", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    await expect(
      updateAuditRunCanonicalFields("run-1", { overallGradeRefined: "B" }, CTX)
    ).resolves.toBe(false);
  });
});

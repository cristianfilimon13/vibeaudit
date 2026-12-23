import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const database = vi.hoisted(() => ({ transaction: null as TxClient | null }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    get acceptedRisk() { return database.transaction?.acceptedRisk; },
    get finding() { return database.transaction?.finding; },
  },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { revertExpiredAcceptedRisks } from "@/lib/audit/runner";

describe("revertExpiredAcceptedRisks", () => {
  it("reopens live findings and preserves the original marks in audit history", async () => {
    await withTx(async (tx) => {
      const deletedAt = new Date("2026-11-01T00:00:00.000Z");
      const user = await tx.user.create({ data: { email: `expire-marks-${crypto.randomUUID()}@example.com` } });
      const project = await tx.project.create({
        data: { userId: user.id, name: "Expire marks", slug: "expire-marks", repoPath: "/tmp/expire-marks" },
      });
      const run = await tx.auditRun.create({
        data: { projectId: project.id, slug: "run", status: "COMPLETED" },
      });
      const prompt = await tx.auditPrompt.create({
        data: {
          domain: "ACCESSIBILITY", version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
          name: "Accessibility", content: "Audit accessibility",
        },
      });
      const result = {
        auditRunId: run.id, auditPromptId: prompt.id, promptVersion: prompt.version,
        markdownRaw: "## Grade: B", grade: "B",
      };
      const older = await tx.auditResult.create({ data: { ...result, deletedAt } });
      const newer = await tx.auditResult.create({ data: result });
      const risk = await tx.acceptedRisk.create({
        data: { projectId: project.id, arId: "AR-001", title: "Expired risk", domains: [], expiresAt: new Date(0) },
      });
      const riskFinding = {
        status: "ACCEPTED_RISK", acceptedRiskId: risk.id, severity: "HIGH", category: "Accessibility",
        title: "Missing accessible label", description: "A form control has no accessible label.",
      } satisfies Omit<Prisma.FindingUncheckedCreateInput, "auditResultId" | "fingerprint">;

      const origin = await tx.finding.create({
        data: { ...riskFinding, auditResultId: older.id, fingerprint: "origin", deletedAt },
      });
      const live = await tx.finding.create({
        data: { ...riskFinding, auditResultId: newer.id, fingerprint: "live", markMovedFromId: origin.id },
      });
      const deletedFinding = await tx.finding.create({
        data: { ...riskFinding, auditResultId: newer.id, fingerprint: "deleted-finding", deletedAt, markMovedFromId: origin.id },
      });
      const deletedResultFinding = await tx.finding.create({
        data: { ...riskFinding, auditResultId: older.id, fingerprint: "deleted-result" },
      });

      database.transaction = tx;
      try {
        await revertExpiredAcceptedRisks(project.id, run.id);
      } finally {
        database.transaction = null;
      }

      const actual = await tx.finding.findMany({
        where: { id: { in: [origin.id, live.id, deletedFinding.id, deletedResultFinding.id] } },
        select: { id: true, status: true, acceptedRiskId: true, markMovedFromId: true },
      });
      expect(actual).toHaveLength(4);
      expect(actual).toEqual(expect.arrayContaining([
        { id: origin.id, status: "ACCEPTED_RISK", acceptedRiskId: risk.id, markMovedFromId: null },
        { id: live.id, status: "OPEN", acceptedRiskId: null, markMovedFromId: null },
        { id: deletedFinding.id, status: "ACCEPTED_RISK", acceptedRiskId: risk.id, markMovedFromId: origin.id },
        { id: deletedResultFinding.id, status: "ACCEPTED_RISK", acceptedRiskId: risk.id, markMovedFromId: null },
      ]));
    });
  });
});

import { expect, it, vi } from "vitest";
import { reconcileCrossRun } from "@/lib/audit/lineage/reconcile";
import { comparativeRuns } from "../helpers/reconcile";
import { dbClient } from "../setup";

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: vi.fn() }));
vi.mock("@/lib/audit/lineage/match-cache", () => ({}));

it("FND-01: identical source, title and path keep the hidden live row and the visible copy", async () => {
  const { prev, fresh } = await comparativeRuns();
  const origin = await prev.finding();
  const duplicate = await fresh.finding();

  const summary = await reconcileCrossRun(fresh.run.id);
  expect(summary).toMatchObject({ carriedCount: 1, newCount: 0 });
  expect(await reconcileCrossRun(fresh.run.id)).toEqual(summary);
  const rows = await dbClient.finding.findMany({
    where: { auditResultId: fresh.result.id, deletedAt: null, source: "LLM" },
    orderBy: { visibleInReport: "asc" },
  });
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({
    id: duplicate.id, fingerprint: duplicate.fingerprint, visibleInReport: false,
  });
  expect(rows[1]).toMatchObject({
    title: origin.title, filePath: origin.filePath, visibleInReport: true,
    lineageStatus: "CARRIED_OVER", sourceMetadata: { carriedFromFindingId: origin.id },
  });
  expect(rows[1].fingerprint).not.toEqual(duplicate.fingerprint);
});

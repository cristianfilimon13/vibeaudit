import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainMatchPair } from "@/lib/audit/domain-match/types";
import type { FindingStatus, Prisma } from "@/generated/prisma";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const logInfo = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({ log: { info: logInfo } }));

import { moveTriageMarks } from "@/lib/audit/domain-match/move-marks";

type Place = { filePath: string | null; category?: string; sourceMetadata?: Prisma.InputJsonObject };

const now = new Date("2026-11-01T00:00:00.000Z");
const liveExpiry = new Date("2026-12-01T00:00:00.000Z");
const form = "src/components/form.tsx";
const dialog = "src/components/dialog.tsx";
const commonFinding = {
  severity: "HIGH" as const, category: "Accessibility", title: "Unlabeled input", description: "Missing label",
};

beforeEach(() => {
  logInfo.mockClear();
});

async function seedResults(tx: TxClient) {
  const user = await tx.user.create({ data: { email: `move-marks-${crypto.randomUUID()}@example.com` } });
  const project = await tx.project.create({
    data: { userId: user.id, name: "Move marks", slug: "move-marks", repoPath: "/tmp/move-marks" },
  });
  const run = await tx.auditRun.create({
    data: { projectId: project.id, slug: "run", status: "COMPLETED" },
  });
  const prompt = await tx.auditPrompt.create({
    data: { domain: "ACCESSIBILITY", version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
      name: "Accessibility", content: "Audit accessibility" },
  });
  const result = {
    auditRunId: run.id, auditPromptId: prompt.id, promptVersion: prompt.version,
    markdownRaw: "## Grade: B", grade: "B", findingsCompleteAt: now,
  };
  const older = await tx.auditResult.create({ data: { ...result, deletedAt: now } });
  const newer = await tx.auditResult.create({ data: result });
  return { project, older, newer };
}

// Pairs every older finding with one newer finding. The older ones are created in the given order.
async function seedGroup(
  tx: TxClient,
  olderFindings: (Place & { status: FindingStatus })[],
  newerFinding: Place,
) {
  const { project, older, newer } = await seedResults(tx);
  const createFinding = (data: Place & Pick<Prisma.FindingUncheckedCreateInput, "auditResultId" | "status" | "createdAt" | "deletedAt">) =>
    tx.finding.create({ data: { ...commonFinding, fingerprint: crypto.randomUUID(), ...data } });
  const target = await createFinding({ ...newerFinding, auditResultId: newer.id });
  const pairs: DomainMatchPair[] = [];
  for (const [index, finding] of olderFindings.entries()) {
    const source = await createFinding({
      ...finding, auditResultId: older.id, createdAt: new Date(index), deletedAt: now,
    });
    pairs.push({ olderFindingId: source.id, newerFindingId: target.id, reason: "Same control" });
  }
  return {
    project,
    pairs,
    move: () => moveTriageMarks(tx, { newerResultId: newer.id, pairs, now }),
    readTarget: () => tx.finding.findUniqueOrThrow({
      where: { id: target.id }, select: { status: true, acceptedRiskId: true, markMovedFromId: true },
    }),
    refusal: ({ olderFindingId, newerFindingId }: DomainMatchPair) =>
      [expect.any(String), { newerResultId: newer.id, olderFindingId, newerFindingId }],
  };
}

describe("moveTriageMarks", () => {
  it("requires unanimous historical marks and leaves triaged or deleted targets alone", async () => {
    await withTx(async (tx) => {
      const { project, older, newer } = await seedResults(tx);
      const createRisk = (arId: string, expiresAt: Date | null, deletedAt: Date | null = null) =>
        tx.acceptedRisk.create({ data: { projectId: project.id, arId, title: arId, domains: [], expiresAt, deletedAt } });
      const live = await createRisk("AR-1", liveExpiry);
      const permanent = await createRisk("AR-2", null);
      const expired = await createRisk("AR-3", now);
      const deleted = await createRisk("AR-4", liveExpiry, now);

      const cases: {
        title: string;
        old: { status: FindingStatus; acceptedRiskId?: string }[];
        newStatus?: FindingStatus;
        deletedAt?: Date;
        transfers: boolean;
      }[] = [
        { title: "all false positive", old: [{ status: "FALSE_POSITIVE" }, { status: "FALSE_POSITIVE" }], transfers: true },
        { title: "same live risk", old: Array.from({ length: 2 }, () => ({ status: "ACCEPTED_RISK", acceptedRiskId: live.id })), transfers: true },
        { title: "non-expiring risk", old: [{ status: "ACCEPTED_RISK", acceptedRiskId: permanent.id }], transfers: true },
        { title: "mixed triage", old: [{ status: "FALSE_POSITIVE" }, { status: "OPEN" }], transfers: false },
        { title: "different risks", old: [
          { status: "ACCEPTED_RISK", acceptedRiskId: live.id },
          { status: "ACCEPTED_RISK", acceptedRiskId: permanent.id },
        ], transfers: false },
        { title: "missing risk", old: [{ status: "ACCEPTED_RISK" }], transfers: false },
        { title: "expired risk", old: [{ status: "ACCEPTED_RISK", acceptedRiskId: expired.id }], transfers: false },
        { title: "deleted risk", old: [{ status: "ACCEPTED_RISK", acceptedRiskId: deleted.id }], transfers: false },
        { title: "previously resolved", old: [{ status: "RESOLVED" }], transfers: false },
        { title: "previously fixed", old: [{ status: "FIXED" }], transfers: false },
        { title: "already accepted", old: [{ status: "FALSE_POSITIVE" }], newStatus: "ACCEPTED_RISK", transfers: false },
        { title: "already fixed", old: [{ status: "FALSE_POSITIVE" }], newStatus: "FIXED", transfers: false },
        { title: "target replaced", old: [{ status: "FALSE_POSITIVE" }], deletedAt: now, transfers: false },
      ];

      const pairs: DomainMatchPair[] = [];
      const expected: { id: string; status: FindingStatus; markMovedFromId: string | null; acceptedRiskId: string | null }[] = [];
      for (const entry of cases) {
        const target = await tx.finding.create({ data: {
          ...commonFinding, auditResultId: newer.id, fingerprint: entry.title, status: entry.newStatus,
          deletedAt: entry.deletedAt, acceptedRiskId: entry.newStatus === "ACCEPTED_RISK" ? live.id : null,
        } });
        const sources = await tx.finding.createManyAndReturn({ data: entry.old.map((mark, index) => ({
          ...commonFinding, auditResultId: older.id, fingerprint: `${entry.title}-${index}`,
          createdAt: new Date(index), deletedAt: now, ...mark,
        })) });
        pairs.push(...[...sources].reverse().map((source) => ({
          olderFindingId: source.id, newerFindingId: target.id, reason: entry.title,
        })));
        expected.push({
          id: target.id,
          status: entry.transfers ? entry.old[0].status : target.status,
          markMovedFromId: entry.transfers ? sources[0].id : null,
          acceptedRiskId: entry.transfers ? entry.old[0].acceptedRiskId ?? null : target.acceptedRiskId,
        });
      }

      expect(await moveTriageMarks(tx, { newerResultId: newer.id, pairs, now })).toBe(3);
      const actual = await tx.finding.findMany({
        where: { auditResultId: newer.id },
        select: { id: true, status: true, markMovedFromId: true, acceptedRiskId: true, visibleInReport: true },
      });
      expect(actual).toHaveLength(expected.length);
      expect(actual).toEqual(expect.arrayContaining(expected.map((entry) => ({ ...entry, visibleInReport: true }))));
    });
  });

  it.each<{ name: string; older: Place; newer: Place }>([
    { name: "the same file", older: { filePath: form }, newer: { filePath: form } },
    { name: "the same file and different categories",
      older: { filePath: form, category: "Accessibility" }, newer: { filePath: form, category: "Security" } },
    { name: "no file on both sides and the same category", older: { filePath: null }, newer: { filePath: null } },
  ])("moves the mark on a pair with $name", async ({ older, newer }) => {
    await withTx(async (tx) => {
      const group = await seedGroup(tx, [{ ...older, status: "FALSE_POSITIVE" }], newer);

      expect(await group.move()).toBe(1);
      expect(await group.readTarget()).toEqual({
        status: "FALSE_POSITIVE", acceptedRiskId: null, markMovedFromId: group.pairs[0].olderFindingId,
      });
      expect(logInfo).not.toHaveBeenCalled();
    });
  });

  it.each<{ name: string; older: Place; newer: Place }>([
    { name: "different files", older: { filePath: form }, newer: { filePath: dialog } },
    { name: "distinct paths removed during refinement",
      older: { filePath: null, sourceMetadata: { rawPathClaim: "src/old folder/route.ts" } },
      newer: { filePath: null, sourceMetadata: { rawPathClaim: "src/new folder/route.ts" } } },
    { name: "a path claim only on one side",
      older: { filePath: null, sourceMetadata: { rawPathClaim: "src/old folder/route.ts" } },
      newer: { filePath: null } },
    { name: "a redacted older path",
      older: { filePath: null, sourceMetadata: { pathRedacted: true } }, newer: { filePath: null } },
    { name: "a redacted newer path",
      older: { filePath: null }, newer: { filePath: null, sourceMetadata: { pathRedacted: true } } },
    { name: "a file only on the newer finding", older: { filePath: null }, newer: { filePath: form } },
    { name: "a file only on the older finding", older: { filePath: form }, newer: { filePath: null } },
    { name: "no file on both sides and different categories",
      older: { filePath: null, category: "Accessibility" }, newer: { filePath: null, category: "Security" } },
  ])("leaves the mark and logs only the ids on a pair with $name", async ({ older, newer }) => {
    await withTx(async (tx) => {
      const group = await seedGroup(tx, [{ ...older, status: "FALSE_POSITIVE" }], newer);

      expect(await group.move()).toBe(0);
      expect(await group.readTarget()).toEqual({ status: "OPEN", acceptedRiskId: null, markMovedFromId: null });
      expect(logInfo.mock.calls).toEqual([group.refusal(group.pairs[0])]);
    });
  });

  it("leaves an accepted risk on a pair with different files", async () => {
    await withTx(async (tx) => {
      const group = await seedGroup(tx, [{ filePath: form, status: "ACCEPTED_RISK" }], { filePath: dialog });
      const risk = await tx.acceptedRisk.create({
        data: { projectId: group.project.id, arId: "AR-1", title: "Accepted", domains: [] },
      });
      await tx.finding.update({
        where: { id: group.pairs[0].olderFindingId }, data: { acceptedRiskId: risk.id },
      });

      expect(await group.move()).toBe(0);
      expect(await group.readTarget()).toEqual({ status: "OPEN", acceptedRiskId: null, markMovedFromId: null });
      expect(logInfo.mock.calls).toEqual([group.refusal(group.pairs[0])]);
    });
  });

  it("takes the mark from the older finding in the same file, not from an earlier one in another file", async () => {
    await withTx(async (tx) => {
      const group = await seedGroup(tx, [
        { filePath: dialog, status: "FALSE_POSITIVE" },
        { filePath: form, status: "FALSE_POSITIVE" },
      ], { filePath: form });

      expect(await group.move()).toBe(1);
      expect(await group.readTarget()).toEqual({
        status: "FALSE_POSITIVE", acceptedRiskId: null, markMovedFromId: group.pairs[1].olderFindingId,
      });
      expect(logInfo.mock.calls).toEqual([group.refusal(group.pairs[0])]);
    });
  });

  it("still requires the same mark on an older finding in another file", async () => {
    await withTx(async (tx) => {
      const group = await seedGroup(tx, [
        { filePath: form, status: "FALSE_POSITIVE" },
        { filePath: dialog, status: "OPEN" },
      ], { filePath: form });

      expect(await group.move()).toBe(0);
      expect(await group.readTarget()).toEqual({ status: "OPEN", acceptedRiskId: null, markMovedFromId: null });
      // The marks disagree, so the file check had no mark to refuse.
      expect(logInfo).not.toHaveBeenCalled();
    });
  });
});

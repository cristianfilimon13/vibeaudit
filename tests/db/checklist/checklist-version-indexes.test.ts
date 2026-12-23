/**
 * The two raw-SQL partial unique indexes on
 * checklist_versions: at most one live DRAFT and one live APPROVED
 * version per project. A soft-deleted version never blocks a new one.
 *
 * A unique violation aborts the Postgres transaction, so every refusal is the
 * LAST statement of its withTx block (which rolls back anyway).
 */
import { describe, expect, it } from "vitest";

import type { ChecklistVersionStatus } from "@/generated/prisma";

import { withTx, type TxClient } from "../helpers/tx-fixture";

async function seedProject(tx: TxClient) {
  const user = await tx.user.create({
    data: { email: `checklist-${crypto.randomUUID()}@example.com` },
  });
  return tx.project.create({
    data: {
      userId: user.id,
      name: `Project ${crypto.randomUUID()}`,
      slug: `project-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-checklist",
    },
  });
}

function createVersion(
  tx: TxClient,
  projectId: string,
  version: number,
  status: ChecklistVersionStatus,
  deletedAt: Date | null = null,
) {
  return tx.checklistVersion.create({
    data: {
      projectId,
      version,
      status,
      catalogVersion: 1,
      trigger: "initial",
      triggerScope: [],
      codeRef: "0".repeat(40),
      codeRefKind: "git_sha",
      deletedAt,
    },
  });
}

describe("checklist_versions partial unique indexes", () => {
  it("exist as partial unique indexes on projectId", async () => {
    await withTx(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
        SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename = 'checklist_versions'
          AND indexname IN (
            'checklist_versions_one_approved_per_project',
            'checklist_versions_one_draft_per_project'
          )
        ORDER BY indexname`;

      expect(rows.map((row) => row.indexname)).toEqual([
        "checklist_versions_one_approved_per_project",
        "checklist_versions_one_draft_per_project",
      ]);
      expect(rows[0].indexdef).toMatch(
        /UNIQUE INDEX .* \("projectId"\) WHERE .*'APPROVED'.*"deletedAt" IS NULL/,
      );
      expect(rows[1].indexdef).toMatch(
        /UNIQUE INDEX .* \("projectId"\) WHERE .*'DRAFT'.*"deletedAt" IS NULL/,
      );
    });
  });

  it("refuses a second live DRAFT on the same project (P2002)", async () => {
    await withTx(async (tx) => {
      const project = await seedProject(tx);
      await createVersion(tx, project.id, 1, "DRAFT");

      await expect(createVersion(tx, project.id, 2, "DRAFT")).rejects.toMatchObject({
        code: "P2002",
      });
    });
  });

  it("refuses a second live APPROVED on the same project (P2002)", async () => {
    await withTx(async (tx) => {
      const project = await seedProject(tx);
      await createVersion(tx, project.id, 1, "APPROVED");

      await expect(createVersion(tx, project.id, 2, "APPROVED")).rejects.toMatchObject({
        code: "P2002",
      });
    });
  });

  it("refuses flipping a second version to APPROVED (the update path, P2002)", async () => {
    await withTx(async (tx) => {
      const project = await seedProject(tx);
      await createVersion(tx, project.id, 1, "APPROVED");
      const draft = await createVersion(tx, project.id, 2, "DRAFT");

      await expect(
        tx.checklistVersion.update({ where: { id: draft.id }, data: { status: "APPROVED" } }),
      ).rejects.toMatchObject({ code: "P2002" });
    });
  });

  it("allows one DRAFT next to one APPROVED on the same project", async () => {
    await withTx(async (tx) => {
      const project = await seedProject(tx);
      await createVersion(tx, project.id, 1, "APPROVED");
      await createVersion(tx, project.id, 2, "DRAFT");

      await expect(
        tx.checklistVersion.count({ where: { projectId: project.id, deletedAt: null } }),
      ).resolves.toBe(2);
    });
  });

  it("does not let a soft-deleted DRAFT or APPROVED block a new one", async () => {
    await withTx(async (tx) => {
      const project = await seedProject(tx);
      const deletedAt = new Date();
      await createVersion(tx, project.id, 1, "DRAFT", deletedAt);
      await createVersion(tx, project.id, 2, "APPROVED", deletedAt);

      await createVersion(tx, project.id, 3, "DRAFT");
      await createVersion(tx, project.id, 4, "APPROVED");

      await expect(
        tx.checklistVersion.count({ where: { projectId: project.id, deletedAt: null } }),
      ).resolves.toBe(2);
    });
  });

  it("allows any number of SUPERSEDED and REJECTED versions", async () => {
    await withTx(async (tx) => {
      const project = await seedProject(tx);
      await createVersion(tx, project.id, 1, "SUPERSEDED");
      await createVersion(tx, project.id, 2, "SUPERSEDED");
      await createVersion(tx, project.id, 3, "REJECTED");
      await createVersion(tx, project.id, 4, "REJECTED");

      await expect(tx.checklistVersion.count({ where: { projectId: project.id } })).resolves.toBe(4);
    });
  });

  it("scopes the rule per project", async () => {
    await withTx(async (tx) => {
      const first = await seedProject(tx);
      const second = await seedProject(tx);
      await createVersion(tx, first.id, 1, "DRAFT");
      await createVersion(tx, second.id, 1, "DRAFT");
      await createVersion(tx, first.id, 2, "APPROVED");
      await createVersion(tx, second.id, 2, "APPROVED");

      await expect(
        tx.checklistVersion.count({ where: { projectId: { in: [first.id, second.id] } } }),
      ).resolves.toBe(4);
    });
  });
});

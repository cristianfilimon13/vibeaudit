import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import type { Prisma } from "@/generated/prisma";
import { withTx } from "../helpers/tx-fixture";

const migrationPath = new URL(
  "../../../prisma/migrations/20261130120000_audit_result_findings_complete_at/migration.sql",
  import.meta.url,
);

it("backfills graded compiled and refined results, including replaced history, but not results that lost findings while live", async () => {
  const migration = await readFile(migrationPath, "utf8");
  const backfill = migration.match(/^-- BACKFILL:BEGIN\r?\n([\s\S]+?)^-- BACKFILL:END$/m);
  if (!backfill) throw new Error("Migration must delimit the backfill SQL");

  await withTx(async (tx) => {
    const suffix = crypto.randomUUID();
    const user = await tx.user.create({ data: { email: `backfill-${suffix}@example.com` } });
    const project = await tx.project.create({
      data: { userId: user.id, name: "Backfill", slug: `backfill-${suffix}`, repoPath: "/tmp/backfill" },
    });
    const prompt = await tx.auditPrompt.create({
      data: { domain: "ACCESSIBILITY", version: 100_000_000 + Math.floor(Math.random() * 900_000_000), name: "Accessibility", content: "Audit accessibility" },
    });
    const createdAt = new Date("2026-11-01T00:00:00.000Z");
    const refinedAt = new Date("2026-11-02T00:00:00.000Z");
    const reparsedAt = new Date("2026-11-03T00:00:00.000Z");
    const replacedAt = new Date("2026-11-04T00:00:00.000Z");
    type LegacyFinding = { source: "LLM" | "STATIC_ANALYZER"; deletedAt: Date | null };
    const cases: Array<{
      row: Partial<Prisma.AuditResultUncheckedCreateInput>;
      findings?: LegacyFinding[];
      expected: Date | null;
    }> = [
      { row: { gradeRefined: "A", refinedAt }, expected: refinedAt },
      { row: { grade: "B", mode: "COMPILED" }, expected: createdAt },
      {
        // Replaced history: its findings were retired with it, at the same instant.
        row: { grade: "C", refinedAt, deletedAt: replacedAt },
        findings: [
          { source: "LLM", deletedAt: replacedAt },
          { source: "STATIC_ANALYZER", deletedAt: replacedAt },
        ],
        expected: refinedAt,
      },
      { row: { mode: "COMPILED", refinedAt }, expected: null },
      { row: { grade: "D" }, expected: null },
      {
        // Reparsed before this epic: reparse soft-deleted every finding, static ones
        // included, and re-created only the LLM findings. refinedAt stayed.
        row: { grade: "B", refinedAt },
        findings: [
          { source: "STATIC_ANALYZER", deletedAt: reparsedAt },
          { source: "LLM", deletedAt: reparsedAt },
          { source: "LLM", deletedAt: null },
        ],
        expected: null,
      },
      {
        // Reparsed while live, replaced later: the static findings were already gone.
        row: { grade: "C", refinedAt, deletedAt: replacedAt },
        findings: [
          { source: "STATIC_ANALYZER", deletedAt: reparsedAt },
          { source: "LLM", deletedAt: replacedAt },
        ],
        expected: null,
      },
    ];
    const expectedById = new Map<string, Date | null>();
    for (const [index, { row, findings = [], expected }] of cases.entries()) {
      const run = await tx.auditRun.create({
        data: { projectId: project.id, status: "COMPLETED", slug: `backfill-${suffix}-${index}` },
      });
      const result = await tx.auditResult.create({
        data: {
          auditRunId: run.id,
          auditPromptId: prompt.id,
          promptVersion: prompt.version,
          markdownRaw: "Legacy audit result",
          createdAt,
          ...row,
        },
      });
      for (const [findingIndex, finding] of findings.entries()) {
        await tx.finding.create({
          data: {
            auditResultId: result.id,
            severity: "MEDIUM",
            category: "Legacy",
            title: `Legacy finding ${findingIndex}`,
            description: "Legacy finding",
            fingerprint: `legacy-${index}-${findingIndex}`,
            ...finding,
          },
        });
      }
      expectedById.set(result.id, expected);
    }

    await tx.$executeRawUnsafe(backfill[1]);

    const results = await tx.auditResult.findMany({
      where: { id: { in: [...expectedById.keys()] } },
      select: { id: true, findingsCompleteAt: true },
    });
    expect(new Map(results.map(({ id, findingsCompleteAt }) => [id, findingsCompleteAt])))
      .toEqual(expectedById);
  });
});

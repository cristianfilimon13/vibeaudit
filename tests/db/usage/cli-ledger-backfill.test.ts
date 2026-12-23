/**
 * [Bug] CLI runs fill the API spend ledger.
 *
 * The runner used to write the claude_cli total_cost_usd into api_usage.costUsd.
 * The backfill in 20261201120000_cli_usage_cost_to_metadata zeroes those AUDIT
 * rows and keeps the figure in metadata.equivalentCostUsd. The cap check runs
 * the real `assertWithinCap` against the real DB, with `@/lib/prisma` pointed
 * at the rolled-back test transaction.
 */
import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";

import { Prisma } from "@/generated/prisma";
import { assertWithinCap } from "@/lib/usage/enforce";

import { withTx, type TxClient } from "../helpers/tx-fixture";

const dbState = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) {
          throw new Error("Real-DB test client is not set");
        }
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const migrationPath = new URL(
  "../../../prisma/migrations/20261201120000_cli_usage_cost_to_metadata/migration.sql",
  import.meta.url,
);

async function readBackfill(): Promise<string> {
  const migration = await readFile(migrationPath, "utf8");
  const backfill = migration.match(/^-- BACKFILL:BEGIN\r?\n([\s\S]+?)^-- BACKFILL:END$/m);
  if (!backfill) throw new Error("Migration must delimit the backfill SQL");
  return backfill[1];
}

async function withRealTx<T>(fn: (tx: TxClient) => Promise<T>): Promise<T> {
  return withTx(async (tx) => {
    dbState.client = tx;
    try {
      return await fn(tx);
    } finally {
      dbState.client = null;
    }
  });
}

it("moves the claude_cli audit cost into metadata, so a switch to claude_api is not refused for CLI use", async () => {
  const backfill = await readBackfill();

  await withRealTx(async (tx) => {
    const suffix = crypto.randomUUID();
    const user = await tx.user.create({ data: { email: `cli-ledger-${suffix}@example.com` } });
    const project = await tx.project.create({
      data: {
        userId: user.id,
        name: "CLI ledger",
        slug: `cli-ledger-${suffix}`,
        repoPath: "/tmp/cli-ledger",
        monthlyUsdCap: new Prisma.Decimal(10),
      },
    });
    const cliRun = await tx.auditRun.create({
      data: { projectId: project.id, status: "COMPLETED", slug: `cli-${suffix}`, engine: "claude_cli" },
    });
    const apiRun = await tx.auditRun.create({
      data: { projectId: project.id, status: "COMPLETED", slug: `api-${suffix}`, engine: "claude_api" },
    });
    const usage = (
      auditRunId: string,
      kind: string,
      costUsd: number,
      metadata?: Prisma.InputJsonObject,
    ) =>
      tx.apiUsage.create({
        data: {
          userId: user.id,
          projectId: project.id,
          auditRunId,
          model: "claude-sonnet-5",
          kind,
          inputTokens: 45_000,
          outputTokens: 6_000,
          costUsd: new Prisma.Decimal(costUsd),
          metadata,
        },
      });

    // Five CLI domains at $2.67 = $13.35 of subscription use, over the $10 cap.
    const cliAudit = await Promise.all([0, 1, 2, 3].map(() => usage(cliRun.id, "AUDIT", 2.67)));
    const cliLostWork = await usage(cliRun.id, "AUDIT", 2.67, {
      lostWork: true,
      trigger: "watchdog_requeue",
      domain: "SECURITY",
    });
    const cliReviewer = await usage(cliRun.id, "REFINEMENT_REVIEWER", 0, { batch: 1 });
    const apiAudit = await usage(apiRun.id, "AUDIT", 1.25);

    // The symptom: the CLI amount blocks the first run on the instance key.
    const before = await assertWithinCap({ projectId: project.id, estimatedCost: new Prisma.Decimal(5) });
    expect(before.ok).toBe(false);
    expect(before.currentSpend.toString()).toBe("14.6");

    await tx.$executeRawUnsafe(backfill);

    const after = await assertWithinCap({ projectId: project.id, estimatedCost: new Prisma.Decimal(5) });
    expect(after.ok).toBe(true);
    expect(after.currentSpend.toString()).toBe("1.25");

    const rows = new Map(
      (
        await tx.apiUsage.findMany({
          where: { projectId: project.id },
          select: { id: true, costUsd: true, metadata: true, inputTokens: true, outputTokens: true },
        })
      ).map((row) => [row.id, row]),
    );
    for (const { id } of cliAudit) {
      expect(rows.get(id)?.costUsd.toString()).toBe("0");
      expect(rows.get(id)?.metadata).toEqual({ equivalentCostUsd: 2.67 });
      expect(rows.get(id)?.inputTokens).toBe(45_000);
      expect(rows.get(id)?.outputTokens).toBe(6_000);
    }
    expect(rows.get(cliLostWork.id)?.costUsd.toString()).toBe("0");
    expect(rows.get(cliLostWork.id)?.metadata).toEqual({
      lostWork: true,
      trigger: "watchdog_requeue",
      domain: "SECURITY",
      equivalentCostUsd: 2.67,
    });
    expect(rows.get(cliReviewer.id)?.metadata).toEqual({ batch: 1 });
    expect(rows.get(apiAudit.id)?.costUsd.toString()).toBe("1.25");
    expect(rows.get(apiAudit.id)?.metadata).toBeNull();

    // Idempotent: a second pass finds no non-zero claude_cli audit row.
    expect(await tx.$executeRawUnsafe(backfill)).toBe(0);
  });
});

// A single-domain re-audit reuses the latest COMPLETED run and runs on the
// instance's current engine, without changing run.engine. So the run's engine
// proves the engine only for the rows the full run wrote, before its first
// refinement. A later row is zeroed only when the call itself shows the CLI.
it("zeroes only the calls the CLI made when a run mixes engines", async () => {
  const backfill = await readBackfill();

  await withRealTx(async (tx) => {
    const suffix = crypto.randomUUID();
    const hour = 60 * 60 * 1000;
    const start = Date.now() - 120 * hour;
    const fullRun = new Date(start + 24 * hour);
    const firstRefinement = new Date(start + 25 * hour);
    const reaudit = new Date(start + 72 * hour);

    const user = await tx.user.create({ data: { email: `cli-mixed-${suffix}@example.com` } });
    const project = await tx.project.create({
      data: {
        userId: user.id,
        name: "CLI mixed",
        slug: `cli-mixed-${suffix}`,
        repoPath: "/tmp/cli-mixed",
        monthlyUsdCap: new Prisma.Decimal(10),
        createdAt: new Date(start),
      },
    });
    const run = (engine: "claude_cli" | "claude_api", status: "COMPLETED" | "FAILED") =>
      tx.auditRun.create({
        data: { projectId: project.id, status, slug: `${engine}-${crypto.randomUUID()}`, engine },
      });
    const refinement = (auditRunId: string) =>
      tx.auditRefinementRun.create({
        data: {
          auditRunId,
          status: "COMPLETED",
          rulesVersion: "test",
          reviewerModelVersion: "test",
          reviewerPromptVersion: "v1",
          createdAt: firstRefinement,
        },
      });
    const audit = (auditRunId: string, costUsd: number, createdAt: Date, model = "claude-sonnet-5") =>
      tx.apiUsage.create({
        data: {
          userId: user.id,
          projectId: project.id,
          auditRunId,
          model,
          kind: "AUDIT",
          inputTokens: 45_000,
          outputTokens: 6_000,
          costUsd: new Prisma.Decimal(costUsd),
          createdAt,
        },
      });

    // A claude_cli run, re-audited later while the instance ran claude_api.
    const cliRun = await run("claude_cli", "COMPLETED");
    await refinement(cliRun.id);
    const cliFullRun = await audit(cliRun.id, 2.67, fullRun);
    const reauditOnCliRun = await audit(cliRun.id, 1.1, reaudit);

    // A claude_api run, re-audited later while the instance ran claude_cli.
    const apiRun = await run("claude_api", "COMPLETED");
    await refinement(apiRun.id);
    const apiFullRun = await audit(apiRun.id, 1.25, fullRun);
    const reauditOnApiRun = await audit(apiRun.id, 2.67, reaudit);
    // The CLI client writes the model "cli" when the CLI reports no model.
    const cliReauditOnApiRun = await audit(apiRun.id, 0.9, reaudit, "cli");

    // A claude_cli run that failed before refinement: no re-audit reaches it.
    const failedCliRun = await run("claude_cli", "FAILED");
    const failedCliAudit = await audit(failedCliRun.id, 2.67, fullRun);

    await tx.$executeRawUnsafe(backfill);

    const rows = new Map(
      (
        await tx.apiUsage.findMany({
          where: { projectId: project.id },
          select: { id: true, costUsd: true, metadata: true },
        })
      ).map((row) => [row.id, row]),
    );
    const expectZeroed = (id: string, equivalentCostUsd: number) => {
      expect(rows.get(id)?.costUsd.toString()).toBe("0");
      expect(rows.get(id)?.metadata).toEqual({ equivalentCostUsd });
    };
    const expectKept = (id: string, costUsd: string) => {
      expect(rows.get(id)?.costUsd.toString()).toBe(costUsd);
      expect(rows.get(id)?.metadata).toBeNull();
    };

    expectZeroed(cliFullRun.id, 2.67);
    expectZeroed(cliReauditOnApiRun.id, 0.9);
    expectZeroed(failedCliAudit.id, 2.67);
    // The ledger does not record which engine made these calls: they stay as they are.
    expectKept(reauditOnCliRun.id, "1.1");
    expectKept(reauditOnApiRun.id, "2.67");
    expectKept(apiFullRun.id, "1.25");

    const after = await assertWithinCap({ projectId: project.id, estimatedCost: new Prisma.Decimal(1) });
    expect(after.currentSpend.toString()).toBe("5.02");
  });
});

// The backfill trusts the run's engine for every row of a claude_cli run that has
// no refinement row. A COMPLETED run should have one, but when it does not, a
// later re-audit on an API engine writes its row on the same run, and the
// backfill cannot tell that call from the CLI calls. This pins the accepted
// result; it does not fix it.
it("accepts a misclassification: a later API re-audit on a claude_cli run with no refinement row is zeroed like the CLI calls", async () => {
  const backfill = await readBackfill();

  await withRealTx(async (tx) => {
    const suffix = crypto.randomUUID();
    const hour = 60 * 60 * 1000;
    const start = Date.now() - 120 * hour;
    const fullRun = new Date(start + 24 * hour);
    const runCompleted = new Date(start + 25 * hour);
    const reaudit = new Date(start + 72 * hour);

    const user = await tx.user.create({ data: { email: `cli-unrefined-${suffix}@example.com` } });
    const project = await tx.project.create({
      data: {
        userId: user.id,
        name: "CLI unrefined",
        slug: `cli-unrefined-${suffix}`,
        repoPath: "/tmp/cli-unrefined",
        monthlyUsdCap: new Prisma.Decimal(10),
        createdAt: new Date(start),
      },
    });
    const cliRun = await tx.auditRun.create({
      data: {
        projectId: project.id,
        status: "COMPLETED",
        slug: `cli-unrefined-${suffix}`,
        engine: "claude_cli",
        createdAt: new Date(start),
        completedAt: runCompleted,
      },
    });
    const audit = (costUsd: number, createdAt: Date) =>
      tx.apiUsage.create({
        data: {
          userId: user.id,
          projectId: project.id,
          auditRunId: cliRun.id,
          model: "claude-sonnet-5",
          kind: "AUDIT",
          inputTokens: 45_000,
          outputTokens: 6_000,
          costUsd: new Prisma.Decimal(costUsd),
          createdAt,
        },
      });

    const cliFullRun = await audit(2.67, fullRun);
    // A single-domain re-audit on claude_api, after the run completed. It names
    // an API model, so only the missing refinement row puts it in the backfill.
    const apiReaudit = await audit(1.1, reaudit);

    const before = await assertWithinCap({ projectId: project.id, estimatedCost: new Prisma.Decimal(1) });
    expect(before.currentSpend.toString()).toBe("3.77");

    // The row count of the UPDATE covers the whole database, so the checks
    // below read this project's rows by id.
    await tx.$executeRawUnsafe(backfill);

    const rows = new Map(
      (
        await tx.apiUsage.findMany({
          where: { projectId: project.id },
          select: { id: true, costUsd: true, metadata: true },
        })
      ).map((row) => [row.id, row]),
    );
    expect(rows.get(cliFullRun.id)?.costUsd.toString()).toBe("0");
    expect(rows.get(cliFullRun.id)?.metadata).toEqual({ equivalentCostUsd: 2.67 });
    // The API charge leaves the ledger the same way the CLI figure does.
    expect(rows.get(apiReaudit.id)?.costUsd.toString()).toBe("0");
    expect(rows.get(apiReaudit.id)?.metadata).toEqual({ equivalentCostUsd: 1.1 });

    const after = await assertWithinCap({ projectId: project.id, estimatedCost: new Prisma.Decimal(1) });
    expect(after.currentSpend.toString()).toBe("0");
  });
});

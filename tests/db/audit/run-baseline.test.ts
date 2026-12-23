import { describe, expect, it, vi } from "vitest";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const database = vi.hoisted(() => ({ transaction: null as TxClient | null }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    get auditRun() { return database.transaction?.auditRun; },
  },
}));

import { findComparativeBaseline, isSupersededRun } from "@/lib/audit/run-baseline";

const day = (n: number) => new Date(Date.UTC(2026, 10, n));

// The project is on `main`. Every row below completes later than the one before it.
async function withRuns<T>(
  fn: (input: {
    project: { id: string; repoType: string; repoPath: string; branch: string };
    addRun: (
      slug: string,
      data: {
        branch: string | null;
        completedOn: number;
        offMain?: boolean;
        status?: "FAILED";
        deletedAt?: Date;
      }
    ) => Promise<string>;
  }) => Promise<T>
) {
  await withTx(async (tx) => {
    const user = await tx.user.create({ data: { email: `baseline-${crypto.randomUUID()}@example.com` } });
    const project = await tx.project.create({
      data: {
        userId: user.id, name: "Baseline", slug: "baseline",
        repoType: "github_app", repoPath: "https://github.com/acme/widgets", branch: "main",
      },
    });
    database.transaction = tx;
    try {
      await fn({
        project,
        addRun: async (slug, { branch, completedOn, offMain, status, deletedAt }) =>
          (
            await tx.auditRun.create({
              data: {
                projectId: project.id, slug, branch, offMain, deletedAt,
                status: status ?? "COMPLETED", completedAt: day(completedOn),
              },
            })
          ).id,
      });
    } finally {
      database.transaction = null;
    }
  });
}

describe("findComparativeBaseline", () => {
  it("is the run of the branch that completed last", async () => {
    await withRuns(async ({ project, addRun }) => {
      // Created first, completed last: the order is by completion.
      const main = await addRun("main-2", { branch: "main", completedOn: 4 });
      await addRun("main-1", { branch: "main", completedOn: 2 });
      const feature = await addRun("feature", { branch: "feature/x", completedOn: 6 });
      await addRun("failed", { branch: "main", completedOn: 8, status: "FAILED" });
      await addRun("deleted", { branch: "main", completedOn: 9, deletedAt: day(10) });

      expect((await findComparativeBaseline(project, "main"))?.id).toBe(main);
      expect((await findComparativeBaseline(project, "feature/x"))?.id).toBe(feature);
      expect(await findComparativeBaseline(project, "release/2")).toBeNull();
    });
  });

  it("counts a run with no stored branch as the project's branch only", async () => {
    await withRuns(async ({ project, addRun }) => {
      const old = await addRun("old", { branch: null, completedOn: 1 });

      expect((await findComparativeBaseline(project, "main"))?.id).toBe(old);
      expect(await findComparativeBaseline(project, "feature/x")).toBeNull();
    });
  });

  it("ignores the branch on a plain folder", async () => {
    await withRuns(async ({ project, addRun }) => {
      const run = await addRun("folder", { branch: "main", completedOn: 1 });
      const folder = { ...project, repoType: "filesystem", repoPath: "/nonexistent/plain-folder" };

      expect((await findComparativeBaseline(folder, "develop"))?.id).toBe(run);
    });
  });
});

// A re-audit sets a new completion time only on a run that no newer run supersedes.
describe("isSupersededRun", () => {
  it("counts every newer run of the branch, after the branch became the main one", async () => {
    await withRuns(async ({ project, addRun }) => {
      const promoted = { ...project, branch: "fix/auth" };
      const offMain = { branch: "fix/auth", offMain: true };
      const onMain = { branch: "fix/auth", offMain: false };
      const older = await addRun("older", { ...offMain, completedOn: 1 });
      const newer = await addRun("newer", { ...onMain, completedOn: 2 });

      expect(await isSupersededRun(promoted, { id: older, ...offMain })).toBe(true);
      expect(await isSupersededRun(promoted, { id: newer, ...onMain })).toBe(false);
      expect((await findComparativeBaseline(promoted, "fix/auth"))?.id).toBe(newer);
    });
  });

  it("counts a newer run with no stored branch on the main branch", async () => {
    await withRuns(async ({ project, addRun }) => {
      const main = { branch: "main", offMain: true };
      const older = await addRun("older", { ...main, completedOn: 1 });
      await addRun("newer", { branch: null, completedOn: 2 });

      expect(await isSupersededRun(project, { id: older, ...main })).toBe(true);
    });
  });

  it("counts the newer run that gives the project's grade, on any branch", async () => {
    await withRuns(async ({ project, addRun }) => {
      const older = await addRun("older", { branch: "develop", completedOn: 1 });
      await addRun("newer", { branch: "main", completedOn: 2 });

      expect(await isSupersededRun(project, { id: older, branch: "develop", offMain: false })).toBe(
        true
      );
    });
  });

  it("keeps the branches off the main branch apart", async () => {
    await withRuns(async ({ project, addRun }) => {
      const auth = { branch: "fix/auth", offMain: true };
      const ui = { branch: "fix/ui", offMain: true };
      const main = { branch: "main", offMain: false };
      const mainRun = await addRun("main", { ...main, completedOn: 1 });
      const authRun = await addRun("auth", { ...auth, completedOn: 2 });
      const uiRun = await addRun("ui", { ...ui, completedOn: 3 });

      expect(await isSupersededRun(project, { id: mainRun, ...main })).toBe(false);
      expect(await isSupersededRun(project, { id: authRun, ...auth })).toBe(false);
      expect(await isSupersededRun(project, { id: uiRun, ...ui })).toBe(false);
    });
  });

  it("skips a newer run that failed or was deleted", async () => {
    await withRuns(async ({ project, addRun }) => {
      const run = await addRun("run", { branch: "main", completedOn: 1 });
      await addRun("failed", { branch: "main", completedOn: 2, status: "FAILED" });
      await addRun("deleted", { branch: "main", completedOn: 3, deletedAt: day(4) });

      expect(await isSupersededRun(project, { id: run, branch: "main", offMain: false })).toBe(false);
    });
  });

  it.each([true, false])("ignores the branch on a plain folder (offMain %s)", async (offMain) => {
    await withRuns(async ({ project, addRun }) => {
      const older = await addRun("older", { branch: "fix/auth", offMain, completedOn: 1 });
      const newer = await addRun("newer", { branch: "fix/ui", offMain: true, completedOn: 2 });
      const folder = { ...project, repoType: "filesystem", repoPath: "/nonexistent/plain-folder" };

      expect(await isSupersededRun(folder, { id: older, branch: "fix/auth", offMain })).toBe(true);
      expect(await isSupersededRun(folder, { id: newer, branch: "fix/ui", offMain: true })).toBe(
        false
      );
    });
  });
});

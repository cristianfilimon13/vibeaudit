import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withTx, type TxClient } from "../helpers/tx-fixture";

// Bug: the projects list showed "1 critical · 225 findings" while the project
// page showed "0 critical · 172 findings" for the same run. The list counted
// every live finding with its raw severity; the project page counts the
// grade-bearing set (visible, OPEN or RESOLVED) with the reviewer's severity.
// The projects list, the project page and the sidebar must show one number.

const dbState = vi.hoisted(() => ({ client: null as unknown }));
const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) throw new Error("Real-DB test client is not set");
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

// Like Next's data cache inside its TTL: the same key parts return the value
// stored by the first call. A surface that caches its counts shows them stale.
const cacheStore = vi.hoisted(() => new Map<string, unknown>());
vi.mock("next/cache", () => ({
  unstable_cache:
    <A extends unknown[], R>(fn: (...args: A) => R, keyParts: string[] = []) =>
    (...args: A) => {
      const key = JSON.stringify([keyParts, args]);
      if (!cacheStore.has(key)) cacheStore.set(key, fn(...args));
      return cacheStore.get(key) as R;
    },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ GITHUB_APP_SLUG: null, DEFAULT_PROJECT_CAP_USD: null }),
}));

vi.mock("@/lib/audit/backend", () => ({
  getAuditBackendStatus: vi.fn().mockResolvedValue({
    engine: "claude_cli",
    backend: "claude_cli",
    source: "test",
  }),
}));

import { GET as listProjects } from "@/app/api/projects/route";
import { GET as getProject } from "@/app/api/projects/[id]/route";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import { getSidebarProjects } from "@/lib/redesign/sidebar-projects";
import { aggregateSeverityCounts } from "@/lib/redesign/aggregate-severity";
import type { SeverityCounts } from "@/lib/redesign/severity";

type FindingSeed = {
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
  reviewedSeverity?: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
  status?: "OPEN" | "RESOLVED" | "FIXED" | "ACCEPTED_RISK" | "FALSE_POSITIVE";
  visibleInReport?: boolean;
  deletedAt?: Date;
  source?: "STATIC_ANALYZER";
};

// `(domain, version)` is unique, and one test can seed the same domain twice.
let promptVersion = 900_000;

async function seedResult(
  tx: TxClient,
  runId: string,
  domain: "SECURITY" | "PERFORMANCE" | "DEVOPS",
  findings: FindingSeed[],
) {
  const prompt = await tx.auditPrompt.create({
    data: {
      domain,
      name: `${domain} parity`,
      content: "prompt",
      version: promptVersion++,
    },
  });
  const result = await tx.auditResult.create({
    data: {
      auditRunId: runId,
      auditPromptId: prompt.id,
      markdownRaw: "raw",
      promptVersion: prompt.version,
      // Frozen at completion, before the reviewer and the user changed things.
      grade: "E",
      gradeRefined: "E",
      score: 40,
      scoreRefined: 40,
    },
  });
  for (const [index, finding] of findings.entries()) {
    await tx.finding.create({
      data: {
        auditResultId: result.id,
        category: "parity",
        title: `${domain} finding ${index}`,
        description: "d",
        fingerprint: `${result.id}-${index}`,
        ...finding,
      },
    });
  }
  return result;
}

async function seedProject(tx: TxClient) {
  const user = await tx.user.create({ data: { email: `parity-${crypto.randomUUID()}@example.com` } });
  const project = await tx.project.create({
    data: {
      userId: user.id,
      name: `Parity ${crypto.randomUUID()}`,
      slug: `parity-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-parity",
    },
  });
  const completed = await tx.auditRun.create({
    data: {
      projectId: project.id,
      slug: "2026-11-25",
      status: "COMPLETED",
      overallGrade: "E",
      overallGradeRefined: "E",
      overallCleanupEffort: "XL",
      createdAt: new Date("2026-11-25T10:00:00.000Z"),
      completedAt: new Date("2026-11-25T11:00:00.000Z"),
    },
  });

  await seedResult(tx, completed.id, "SECURITY", [
    { severity: "CRITICAL", visibleInReport: false }, // hidden by refinement
    { severity: "HIGH", reviewedSeverity: "MEDIUM" }, // reviewer downgrade
    { severity: "HIGH" },
    { severity: "HIGH", status: "ACCEPTED_RISK" },
  ]);
  await seedResult(tx, completed.id, "PERFORMANCE", [
    { severity: "MEDIUM", status: "FIXED" },
    { severity: "LOW", status: "RESOLVED" },
    { severity: "INFO" },
    { severity: "CRITICAL", deletedAt: new Date("2026-11-25T12:00:00.000Z") },
  ]);

  // A newer run that is still running: its partial findings are not the
  // "last run" anywhere yet.
  const running = await tx.auditRun.create({
    data: {
      projectId: project.id,
      slug: "2026-11-25-2",
      status: "RUNNING",
      createdAt: new Date("2026-11-25T13:00:00.000Z"),
    },
  });
  const runningResult = await seedResult(tx, running.id, "SECURITY", [{ severity: "CRITICAL" }]);

  return { user, project, completed, running, runningResult };
}

function sessionFor(userId: string) {
  return { user: { id: userId, role: "USER", isSuperAdmin: false } };
}

const normalize = (counts: SeverityCounts | null | undefined) => aggregateSeverityCounts([counts]);

const EXPECTED_COUNTS = { critical: 0, high: 1, medium: 1, low: 1, info: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  cacheStore.clear();
  dbState.client = null;
});

async function loadProjectPage(projectId: string) {
  const res = await getProject(new NextRequest(`http://localhost/api/projects/${projectId}`), {
    params: Promise.resolve({ id: projectId }),
  });
  expect(res.status).toBe(200);
  const detail = await res.json();
  return {
    counts: aggregateSeverityCounts(
      detail.latestScores.map((d: { severityCounts: SeverityCounts }) => d.severityCounts),
    ),
    total: detail.latestScores.reduce(
      (sum: number, d: { findingsCount: number }) => sum + d.findingsCount,
      0,
    ),
    grade: (detail.liveGrade?.grade ?? null) as string | null,
    score: (detail.liveGrade?.score ?? null) as number | null,
    cleanupEffort: detail.overallCleanupEffort as string | null,
    coverage: detail.coverage as RunCoverage | null,
    trend: detail.auditRuns
      .filter((run: { offMain: boolean }) => !run.offMain)
      .map((run: { id: string; trendScore: number | null; partial: boolean }) => [
        run.id,
        run.trendScore,
        run.partial,
      ]) as [string, number | null, boolean][],
  };
}

async function loadListItem(projectId: string) {
  const res = await listProjects(new NextRequest("http://localhost/api/projects"));
  expect(res.status).toBe(200);
  return (await res.json()).data.find((p: { id: string }) => p.id === projectId);
}

describe("severity counts: projects list, project page and sidebar agree", () => {
  it("the project page counts the grade-bearing set with the reviewer's severity", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { user, project } = await seedProject(tx);
      mockGetAuthSession.mockResolvedValue(sessionFor(user.id));

      const page = await loadProjectPage(project.id);

      expect(page.counts).toEqual(EXPECTED_COUNTS);
      expect(page.total).toBe(4);
      expect(page.grade).toBe("D");
      expect(page.score).toBe(75);
    });
  });

  it("the projects list shows the same counts, grade and score as the project page", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { user, project } = await seedProject(tx);
      mockGetAuthSession.mockResolvedValue(sessionFor(user.id));
      const page = await loadProjectPage(project.id);

      const item = await loadListItem(project.id);

      expect(normalize(item.severityCounts)).toEqual(page.counts);
      expect(item.findingCount).toBe(page.total);
      expect(item.overallGrade).toBe(page.grade);
      expect(item.score).toBe(page.score);
      expect(item.overallCleanupEffort).toBe(page.cleanupEffort);
    });
  });

  it("the sidebar shows the same counts and grade as the project page", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { user, project } = await seedProject(tx);
      mockGetAuthSession.mockResolvedValue(sessionFor(user.id));
      const page = await loadProjectPage(project.id);

      const item = (await getSidebarProjects(user.id)).find((p) => p.id === project.id);

      expect(normalize(item?.severityCounts)).toEqual(page.counts);
      expect(item?.findingCount).toBe(page.total);
      expect(item?.grade).toBe(page.grade);
      expect(item?.cleanupEffort).toBe(page.cleanupEffort);
    });
  });

  it("the projects list finds the last completed run behind three newer runs that did not complete", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { user, project } = await seedProject(tx);
      mockGetAuthSession.mockResolvedValue(sessionFor(user.id));
      // With the RUNNING run from the seed, three runs are newer than the
      // completed one.
      for (const hour of [14, 15]) {
        await tx.auditRun.create({
          data: {
            projectId: project.id,
            slug: `2026-11-25-failed-${hour}`,
            status: "FAILED",
            createdAt: new Date(`2026-11-25T${hour}:00:00.000Z`),
          },
        });
      }
      const page = await loadProjectPage(project.id);

      const item = await loadListItem(project.id);

      expect(normalize(item.severityCounts)).toEqual(page.counts);
      expect(item.findingCount).toBe(page.total);
      expect(item.overallGrade).toBe(page.grade);
      expect(item.score).toBe(page.score);
      expect(item.lastCompletedAt).toBe("2026-11-25T11:00:00.000Z");
    });
  });

  it("the sidebar shows a finding status change made after its last render", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { user, project } = await seedProject(tx);
      mockGetAuthSession.mockResolvedValue(sessionFor(user.id));
      await getSidebarProjects(user.id);

      // The user accepts the risk of the only grade-bearing HIGH.
      await tx.finding.updateMany({
        where: {
          auditResult: { auditRun: { projectId: project.id, status: "COMPLETED" } },
          severity: "HIGH",
          reviewedSeverity: null,
          status: "OPEN",
        },
        data: { status: "ACCEPTED_RISK" },
      });
      const page = await loadProjectPage(project.id);
      expect(page.counts.high).toBe(0);

      const item = (await getSidebarProjects(user.id)).find((p) => p.id === project.id);

      expect(normalize(item?.severityCounts)).toEqual(page.counts);
      expect(item?.findingCount).toBe(page.total);
      expect(item?.grade).toBe(page.grade);
    });
  });

  it("the sidebar shows a run that refinement finished after its last render", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { user, project, running, runningResult } = await seedProject(tx);
      mockGetAuthSession.mockResolvedValue(sessionFor(user.id));
      await getSidebarProjects(user.id);

      // Refinement downgrades the running run's CRITICAL, then the run completes.
      await tx.finding.updateMany({
        where: { auditResultId: runningResult.id },
        data: { reviewedSeverity: "HIGH" },
      });
      await tx.auditRun.update({
        where: { id: running.id },
        data: { status: "COMPLETED", completedAt: new Date("2026-11-25T14:00:00.000Z") },
      });
      const page = await loadProjectPage(project.id);
      expect(page.counts).toEqual({ critical: 0, high: 1, medium: 0, low: 0, info: 0 });

      const item = (await getSidebarProjects(user.id)).find((p) => p.id === project.id);

      expect(normalize(item?.severityCounts)).toEqual(page.counts);
      expect(item?.findingCount).toBe(page.total);
      expect(item?.grade).toBe(page.grade);
    });
  });

  // A run on another branch is newer and worse: no project number follows it.
  describe("a newer completed run off the main branch", () => {
    async function seedOffMainRun(tx: TxClient, projectId: string) {
      const run = await tx.auditRun.create({
        data: {
          projectId,
          slug: "2026-11-26",
          status: "COMPLETED",
          branch: "fix/auth",
          offMain: true,
          overallCleanupEffort: "XS",
          createdAt: new Date("2026-11-26T10:00:00.000Z"),
          completedAt: new Date("2026-11-26T11:00:00.000Z"),
        },
      });
      await seedResult(tx, run.id, "SECURITY", [
        { severity: "CRITICAL" },
        { severity: "CRITICAL" },
      ]);
      return run;
    }

    it("changes nothing on the project page, the projects list and the sidebar", async () => {
      await withTx(async (tx) => {
        dbState.client = tx;
        const { user, project } = await seedProject(tx);
        mockGetAuthSession.mockResolvedValue(sessionFor(user.id));
        const pageBefore = await loadProjectPage(project.id);
        const itemBefore = await loadListItem(project.id);
        const [sidebarBefore] = await getSidebarProjects(user.id);

        await seedOffMainRun(tx, project.id);

        expect(await loadProjectPage(project.id)).toEqual(pageBefore);
        const item = await loadListItem(project.id);
        for (const key of [
          "overallGrade",
          "overallCleanupEffort",
          "score",
          "findingCount",
          "severityCounts",
          "lastCompletedAt",
          "hasOnlyOffMainRuns",
        ]) {
          expect(item[key], key).toEqual(itemBefore[key]);
        }
        expect(item.hasOnlyOffMainRuns).toBe(false);
        const [sidebar] = await getSidebarProjects(user.id);
        expect(sidebar).toMatchObject({
          grade: sidebarBefore.grade,
          cleanupEffort: sidebarBefore.cleanupEffort,
          findingCount: sidebarBefore.findingCount,
          severityCounts: sidebarBefore.severityCounts,
        });
      });
    });

    it("alone gives the project no grade, and the projects list says it has runs", async () => {
      await withTx(async (tx) => {
        dbState.client = tx;
        const { user, project, completed, running } = await seedProject(tx);
        mockGetAuthSession.mockResolvedValue(sessionFor(user.id));
        await tx.auditRun.updateMany({
          where: { id: { in: [completed.id, running.id] } },
          data: { deletedAt: new Date() },
        });
        await seedOffMainRun(tx, project.id);

        const page = await loadProjectPage(project.id);
        expect(page).toMatchObject({ total: 0, grade: null, score: null, cleanupEffort: null });

        const item = await loadListItem(project.id);
        expect(item).toMatchObject({
          hasOnlyOffMainRuns: true,
          overallGrade: null,
          score: null,
          findingCount: 0,
          runsCount: 1,
        });
      });
    });
  });

  // The three surfaces give the same answer for a run that left domains out: no
  // grade, the same coverage, and the counts of what was found.
  describe("partial run", () => {
    const PLAN = [["SECURITY"], ["PERFORMANCE"], ["DEVOPS"]];

    /** The completed run of the seed, with a plan of three domains and two results. */
    async function seedPlannedProject(tx: TxClient) {
      const seed = await seedProject(tx);
      await tx.auditRun.update({
        where: { id: seed.completed.id },
        data: { phasePlan: PLAN },
      });
      mockGetAuthSession.mockResolvedValue(sessionFor(seed.user.id));
      return seed;
    }

    /** DEVOPS failed, but it holds a static finding and a grade stored under the old rule. */
    async function seedFailedDevops(tx: TxClient, runId: string) {
      const result = await seedResult(tx, runId, "DEVOPS", [
        { severity: "LOW", source: "STATIC_ANALYZER" },
      ]);
      await tx.auditResult.update({
        where: { id: result.id },
        data: { grade: null, gradeRefined: "A", scoreRefined: 95, findingsCompleteAt: null },
      });
    }

    async function loadSurfaces(userId: string, projectId: string) {
      const page = await loadProjectPage(projectId);
      const item = await loadListItem(projectId);
      const sidebar = (await getSidebarProjects(userId)).find((p) => p.id === projectId)!;
      return {
        page: {
          grade: page.grade,
          cleanupEffort: page.cleanupEffort,
          coverage: page.coverage,
          counts: page.counts,
          total: page.total,
        },
        list: {
          grade: item.overallGrade,
          cleanupEffort: item.overallCleanupEffort,
          coverage: item.coverage,
          counts: normalize(item.severityCounts),
          total: item.findingCount,
        },
        sidebar: {
          grade: sidebar.grade,
          cleanupEffort: sidebar.cleanupEffort,
          coverage: sidebar.coverage,
          counts: normalize(sidebar.severityCounts),
          total: sidebar.findingCount,
        },
        scores: { page: page.score, list: item.score },
        trend: page.trend,
      };
    }

    it("a missing domain: no grade, the same coverage and the same counts", async () => {
      await withTx(async (tx) => {
        dbState.client = tx;
        const { user, project, completed } = await seedPlannedProject(tx);

        const surfaces = await loadSurfaces(user.id, project.id);

        expect(surfaces.page).toEqual({
          grade: null,
          cleanupEffort: null,
          coverage: {
            basis: "plan",
            planned: 3,
            evaluated: 2,
            notEvaluated: [{ domain: "DEVOPS", outcome: "MISSING" }],
            complete: false,
          },
          counts: EXPECTED_COUNTS,
          total: 4,
        });
        expect(surfaces.list).toEqual(surfaces.page);
        expect(surfaces.sidebar).toEqual(surfaces.page);
        expect(surfaces.scores).toEqual({ page: null, list: null });
        expect(surfaces.trend).toContainEqual([completed.id, null, true]);
      });
    });

    it("a failed domain: its static findings count, its stored grade does not", async () => {
      await withTx(async (tx) => {
        dbState.client = tx;
        const { user, project, completed } = await seedPlannedProject(tx);
        await seedFailedDevops(tx, completed.id);

        const surfaces = await loadSurfaces(user.id, project.id);

        expect(surfaces.page).toMatchObject({
          grade: null,
          cleanupEffort: null,
          coverage: { evaluated: 2, notEvaluated: [{ domain: "DEVOPS", outcome: "FAILED" }] },
          counts: { ...EXPECTED_COUNTS, low: 2 },
          total: 5,
        });
        expect(surfaces.list).toEqual(surfaces.page);
        expect(surfaces.sidebar).toEqual(surfaces.page);
      });
    });

    it("every domain audited: the same grade, effort and complete coverage", async () => {
      await withTx(async (tx) => {
        dbState.client = tx;
        const { user, project, completed } = await seedPlannedProject(tx);
        await seedResult(tx, completed.id, "DEVOPS", []);

        const surfaces = await loadSurfaces(user.id, project.id);

        expect(surfaces.page).toMatchObject({
          grade: "D",
          coverage: { planned: 3, evaluated: 3, complete: true },
          counts: EXPECTED_COUNTS,
        });
        expect(surfaces.page.cleanupEffort).not.toBeNull();
        expect(surfaces.list).toEqual(surfaces.page);
        expect(surfaces.sidebar).toEqual(surfaces.page);
        expect(surfaces.scores.list).toBe(surfaces.scores.page);
        expect(surfaces.trend).toContainEqual([completed.id, surfaces.scores.page, false]);
      });
    });

    it("off the main branch, changes no grade, coverage or trend of the project", async () => {
      await withTx(async (tx) => {
        dbState.client = tx;
        const { user, project, completed } = await seedPlannedProject(tx);
        await seedResult(tx, completed.id, "DEVOPS", []);
        const before = await loadSurfaces(user.id, project.id);
        expect(before.page.grade).toBe("D");

        const offMain = await tx.auditRun.create({
          data: {
            projectId: project.id,
            slug: "2026-11-27",
            status: "COMPLETED",
            branch: "fix/auth",
            offMain: true,
            phasePlan: PLAN,
            createdAt: new Date("2026-11-27T10:00:00.000Z"),
            completedAt: new Date("2026-11-27T11:00:00.000Z"),
          },
        });
        await seedResult(tx, offMain.id, "SECURITY", [{ severity: "CRITICAL" }]);

        expect(await loadSurfaces(user.id, project.id)).toEqual(before);
      });
    });

    it("the responses hold no stored grade that could stand in for the missing one", async () => {
      await withTx(async (tx) => {
        dbState.client = tx;
        const { project } = await seedPlannedProject(tx);

        const res = await getProject(new NextRequest(`http://localhost/api/projects/${project.id}`), {
          params: Promise.resolve({ id: project.id }),
        });
        const detail = await res.json();
        const item = await loadListItem(project.id);

        for (const run of [...detail.auditRuns, ...item.auditRuns]) {
          expect(run).not.toHaveProperty("overallGrade");
          expect(run).not.toHaveProperty("overallGradeRefined");
          expect(run).not.toHaveProperty("overallCleanupEffort");
        }
      });
    });
  });
});

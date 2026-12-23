import type { Prisma } from "@/generated/prisma";
import { branchOfRun } from "@/lib/audit/run-branch";
import { LAST_COMPLETED_RUN_ARGS } from "@/lib/findings/live-counts";
import { prisma } from "@/lib/prisma";
import { isGitSource } from "@/lib/repo/fs-working-copy";
import { isGithubRepoType } from "@/lib/schemas/project";

export interface BaselineProject {
  id: string;
  repoType: string;
  repoPath: string;
  branch: string;
}

/** The runs a comparative run can link. */
const BASELINE_RUN_WHERE = {
  deletedAt: null,
  status: "COMPLETED",
} satisfies Prisma.AuditRunWhereInput;

/** False for a plain folder without git: its runs read the folder, whatever the branch says. */
export async function projectHasBranches(
  project: Pick<BaselineProject, "repoType" | "repoPath">
): Promise<boolean> {
  return isGithubRepoType(project.repoType) || isGitSource(project.repoPath);
}

/**
 * The project's runs that read the same branch, as a Prisma filter. A run is
 * compared only with these: code of another branch can make a finding look fixed
 * or new. A run with no stored branch counts as the project's (`branchOfRun`). A
 * plain folder has no branches, so all its runs read the same source.
 */
export async function runsOnBranchWhere(
  project: BaselineProject,
  branch: string
): Promise<Prisma.AuditRunWhereInput> {
  if (!(await projectHasBranches(project))) return {};
  return branch === project.branch ? { OR: [{ branch }, { branch: null }] } : { branch };
}

/**
 * The run that a comparative run on `branch` links: the branch's latest COMPLETED
 * run, or null. The launch, its estimate and the "Track changes since run #N"
 * toggle all take it from here, so they name one run. It is not the headline
 * filter (`LAST_COMPLETED_RUN_ARGS`): a run on a feature branch compares with an
 * earlier run on that branch, which the headline skips.
 */
export async function findComparativeBaseline(
  project: BaselineProject,
  branch: string
): Promise<{ id: string } | null> {
  return prisma.auditRun.findFirst({
    where: {
      projectId: project.id,
      ...BASELINE_RUN_WHERE,
      ...(await runsOnBranchWhere(project, branch)),
    },
    orderBy: { completedAt: "desc" },
    select: { id: true },
  });
}

/**
 * A newer COMPLETED run comes before this one. `completedAt` orders the runs twice:
 * the latest run on the main branch gives the project's grade
 * (`LAST_COMPLETED_RUN_ARGS`), and the latest run of a branch is the baseline of its
 * next comparative run (`findComparativeBaseline`). A re-audit must not move an older
 * run to the front of either order. Two runs of one branch can differ in `offMain`,
 * because the main branch can change between them.
 */
export async function isSupersededRun(
  project: BaselineProject,
  run: { id: string; branch: string | null; offMain: boolean }
): Promise<boolean> {
  const baseline = await findComparativeBaseline(project, branchOfRun(run, project));
  if (baseline !== null && baseline.id !== run.id) return true;
  if (run.offMain) return false;

  const headline = await prisma.auditRun.findFirst({
    where: { projectId: project.id, ...LAST_COMPLETED_RUN_ARGS.where },
    orderBy: LAST_COMPLETED_RUN_ARGS.orderBy,
    select: { id: true },
  });
  return headline !== null && headline.id !== run.id;
}

export interface BranchBaseline {
  branch: string;
  runId: string;
}

/**
 * The run that `findComparativeBaseline` picks for each branch other than the main
 * one, so the project page can name the baseline of the branch the user picks. A
 * branch with no COMPLETED run is not in the list. A plain folder has no branches.
 */
export async function findBranchBaselines(project: BaselineProject): Promise<BranchBaseline[]> {
  if (!(await projectHasBranches(project))) return [];
  const runs = await prisma.auditRun.findMany({
    // `not` skips the runs with no stored branch too: they count as the main branch.
    where: { projectId: project.id, ...BASELINE_RUN_WHERE, branch: { not: project.branch } },
    orderBy: { completedAt: "desc" },
    distinct: ["branch"],
    select: { id: true, branch: true },
  });
  return runs.flatMap((run) => (run.branch === null ? [] : [{ branch: run.branch, runId: run.id }]));
}

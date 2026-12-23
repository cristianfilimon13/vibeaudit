import {
  isGithubRepoType,
  type RepoType,
  type RepoStatus,
} from "@/lib/schemas/project";
import type { AuditRunFailedPhase, AuditRunStatus } from "@/generated/prisma";
import { projectNeedsPromptGeneration } from "@/lib/audit/prompt-generator";

export interface PhaseTarget {
  status: Extract<
    AuditRunStatus,
    "PREPARING_CLONE" | "PREPARING_INDEX" | "PREPARING_PROMPTS" | "PENDING"
  >;
  failedPhase: AuditRunFailedPhase;
}

export async function derivePhase(
  project: {
    id: string;
    repoType: RepoType;
    repoStatus: RepoStatus;
    lastIndexedSha: string | null;
  },
  graphIndexingEnabled: boolean
): Promise<PhaseTarget> {
  // Filesystem projects always start at CLONE: the repo-clone worker
  // refreshes the working copy on every run, so the audit reads the current
  // committed state of the project's branch, never the (possibly read-only) source.
  if (!isGithubRepoType(project.repoType)) {
    return { status: "PREPARING_CLONE", failedPhase: "CLONE" };
  }

  // Github repos with no clone yet, or where a clone is mid-flight, start at CLONE.
  if (project.repoStatus === "PENDING" || project.repoStatus === "CLONING") {
    return { status: "PREPARING_CLONE", failedPhase: "CLONE" };
  }
  if (project.repoStatus === "FAILED") {
    // Retry from the failed phase. CLONE is the safest assumption; the
    // worker is idempotent on already-cloned repos.
    return { status: "PREPARING_CLONE", failedPhase: "CLONE" };
  }

  // Graph not yet built.
  if (graphIndexingEnabled) {
    if (project.repoStatus === "INDEXING") {
      return { status: "PREPARING_INDEX", failedPhase: "INDEX" };
    }
    // Project is READY but graph was never built (e.g. cloned with the graph
    // flag off, then operator flipped it on). Without this arm we'd jump to
    // PENDING and the runner's graphFresh check would FAIL the run.
    if (project.repoStatus === "READY" && !project.lastIndexedSha) {
      return { status: "PREPARING_INDEX", failedPhase: "INDEX" };
    }
  }

  // Coverage check, not status. The old
  // `promptGenerationStatus !== "COMPLETED"` gate latches COMPLETED from
  // whichever generation last ran for this project and would never re-fire
  // when the set of `active: true` AuditPrompt rows changes (a newly active
  // domain has no project config yet) — see projectNeedsPromptGeneration.
  if (await projectNeedsPromptGeneration(project.id)) {
    return { status: "PREPARING_PROMPTS", failedPhase: "PROMPTS" };
  }

  // Everything ready — straight to PENDING for the audit worker.
  return { status: "PENDING", failedPhase: "AUDIT" };
}

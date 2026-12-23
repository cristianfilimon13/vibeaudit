import { validateEnv } from "@/lib/env";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { readProjectActivity } from "@/lib/audit/project-activity";
import { withProjectOwner } from "@/lib/queue/project-work";
import type { NextRequest } from "next/server";

import {
  badRequest,
  conflict,
  forbidden,
  getAuthSession,
  notFound,
  parseBody,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { isSameProjectSourceRepository } from "@/lib/audit/source-swap";
import { CLEARED_DISCONNECT } from "@/lib/github/project-disconnect";
import {
  checkCandidateGithubAccess,
  githubAccessErrorResponse,
} from "@/lib/github/repo-access";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { isPrismaKnownError } from "@/lib/prisma-errors";
import { getRepoCloneQueue } from "@/lib/queue/repo-clone-queue";
import { enqueueProjectJob } from "@/lib/queue/signing";
import { projectSourceUpdateSchema, repoPathIssue } from "@/lib/schemas/project";
import {
  assertFilesystemRepoAllowed,
  FilesystemDisabledError,
} from "@/lib/audit/tools/path-guard";

type RouteContext = { params: Promise<{ id: string }> };

function serializeProjectSource(project: {
  id: string;
  repoType: string;
  repoPath: string;
  installationId: string | null;
  githubRepoId: bigint | null;
  disconnectedAt: Date | null;
  repoStatus: string;
  repoCloneError: string | null;
  lastIndexedSha: string | null;
}) {
  return {
    ...project,
    githubRepoId: project.githubRepoId?.toString() ?? null,
  };
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const limited = await enforceUserRateLimit(session.user.id, "repo-clone", {
      windowMs: 60_000,
      maxRequests: validateEnv().RATE_LIMIT_CLONE_PER_MIN,
    });
    if (limited) return limited;

    const { id } = await context.params;
    const owned = { id, userId: session.user.id, deletedAt: null };
    const visible = await prisma.project.findFirst({ where: owned, select: { id: true } });
    if (!visible) return notFound("Project");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = projectSourceUpdateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    log.apiCall("ProjectSource", "PATCH", {
      userId: session.user.id,
      projectId: id,
      repoType: parsed.data.repoType,
    });

    return await withProjectOwner(id, () => conflict("audit_in_progress"), async ({ db }) => {
      // Ownership recovery may itself advance updatedAt. Read the source
      // and the version for the conditional write after that recovery.
      const project = await db.project.findFirst({
        where: owned,
        select: {
          id: true,
          repoType: true,
          repoPath: true,
          installationId: true,
          githubRepoId: true,
          lastIndexedSha: true,
          updatedAt: true,
        },
      });
      if (!project) return notFound("Project");
      const activity = await readProjectActivity(id);
      if (activity) return conflict("audit_in_progress", { auditRunId: activity.auditRunId });

      const repoPathInput = (parsed.data.repoPath ?? project.repoPath).trim();
      // The schema sees only the body. A stored path must fit the new type too.
      const pathIssue = repoPathIssue(parsed.data.repoType, repoPathInput);
      if (pathIssue) {
        return badRequest("Validation failed", { fieldErrors: { repoPath: [pathIssue] } });
      }
      const repoPath =
        parsed.data.repoType === "filesystem"
          ? await resolveFilesystemRepoPath(repoPathInput)
          : repoPathInput;
      if (!repoPath) return badRequest("repoPath is required");

      let installationId: string | null = null;
      let githubRepoId: bigint | null = null;

      if (parsed.data.repoType === "github_app") {
        const nextInstallationId = parsed.data.installationId;
        if (!nextInstallationId) {
          return badRequest("installationId is required");
        }

        const installation = await prisma.githubInstallation.findFirst({
          where: {
            id: nextInstallationId,
            userId: session.user.id,
            deletedAt: null,
          },
          select: {
            id: true,
            suspendedAt: true,
          },
        });
        if (!installation) return forbidden();
        if (installation.suspendedAt) {
          return badRequest("installation_suspended");
        }

        // GitHub decides, with the user's token and the installation's token. An
        // id the client sends must be the id of the repository at the path.
        const access = await checkCandidateGithubAccess({
          userId: session.user.id,
          installationDbId: installation.id,
          repoPath,
          expectedRepoId: parsed.data.githubRepoId,
        });
        if (!access.ok) {
          const { code } = access.failure;
          log.warn("[ProjectSource] Repository access check refused", {
            userId: session.user.id,
            projectId: project.id,
            installationId: installation.id,
            repoPath,
            code,
          });
          if (code === "github_access_lost" || code === "github_repo_changed") {
            return badRequest("repo_not_in_installation");
          }
          return githubAccessErrorResponse(access.failure);
        }

        installationId = installation.id;
        githubRepoId = access.repoId;
      }

      if (parsed.data.repoType === "github_pat") {
        const user = await prisma.user.findUnique({
          where: { id: session.user.id },
          select: { githubTokenEncrypted: true },
        });
        if (!user?.githubTokenEncrypted) {
          return badRequest(
            "No GitHub token configured - add one in Settings and retry."
          );
        }
      }

      if (
        !isSameProjectSourceRepository(project, {
          repoType: parsed.data.repoType,
          repoPath,
          githubRepoId,
        })
      ) {
        return conflict("different_repo");
      }

      const isRemoteGithub =
        parsed.data.repoType === "github_app" ||
        parsed.data.repoType === "github_pat";
      const updatedProject = await db.project.update({
        where: { ...owned, updatedAt: project.updatedAt },
        data: {
          repoType: parsed.data.repoType,
          repoPath,
          installationId,
          githubRepoId,
          ...CLEARED_DISCONNECT,
          repoStatus: isRemoteGithub ? "PENDING" : "READY",
          repoCloneError: null,
        },
        select: {
          id: true,
          repoType: true,
          repoPath: true,
          installationId: true,
          githubRepoId: true,
          disconnectedAt: true,
          repoStatus: true,
          repoCloneError: true,
          lastIndexedSha: true,
        },
      });

      if (isRemoteGithub) {
        await enqueueProjectJob(getRepoCloneQueue(), "clone", { projectId: project.id });
      }

      return success({ project: serializeProjectSource(updatedProject) });
    });
  } catch (error) {
    if (isPrismaKnownError(error, "P2025")) {
      return conflict("The project changed. Refresh the page and try again.");
    }
    if (error instanceof FilesystemDisabledError) {
      return badRequest("filesystem_disabled");
    }
    if (error instanceof Error && error.message === "invalid_filesystem_repo_path") {
      return badRequest("invalid_filesystem_repo_path");
    }
    return serverError(error, "PATCH /api/projects/[id]/source");
  }
}

async function resolveFilesystemRepoPath(repoPath: string): Promise<string> {
  try {
    return await assertFilesystemRepoAllowed(repoPath);
  } catch (error) {
    if (error instanceof FilesystemDisabledError) {
      throw error;
    }

    throw new Error("invalid_filesystem_repo_path", { cause: error });
  }
}

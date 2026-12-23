import { decryptToken } from "@/lib/crypto/token-encryption";
import { getInstallationToken } from "@/lib/github/app-client";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

// Error classes live in a dependency-free leaf module so `app-client.ts` can
// import `SourceDisconnectedError` without a circular import. Re-exported here so
// existing `@/lib/github/credentials` importers keep working unchanged.
export {
  MissingPatError,
  MissingInstallationError,
  ProjectCredentialError,
  SourceDisconnectedError,
} from "@/lib/github/errors";

import {
  MissingPatError,
  MissingInstallationError,
  ProjectCredentialError,
  SourceDisconnectedError,
  type SourceRefusalReason,
} from "@/lib/github/errors";

export type ProjectCredential =
  | { kind: "fs" }
  | { kind: "pat"; token: string }
  | { kind: "app"; token: string; installationId: bigint }
  | { kind: "disconnected"; reason: SourceRefusalReason };

/**
 * Resolves credentials for trusted server-side callers.
 *
 * Route handlers must verify `project.userId === session.user.id` before calling
 * this helper. Workers run on internal project ids and do not have a request user,
 * so the owner compare below is the only check they get: a project runs on an App
 * installation only when its owner also owns the installation.
 */
export async function getCredentialForProject(
  projectId: string
): Promise<ProjectCredential> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: {
      id: true,
      userId: true,
      repoType: true,
      githubRepoId: true,
      disconnectedAt: true,
      user: {
        select: { githubTokenEncrypted: true },
      },
      installation: {
        select: {
          installationId: true,
          userId: true,
          suspendedAt: true,
          deletedAt: true,
        },
      },
    },
  });

  if (!project) {
    throw new ProjectCredentialError(projectId);
  }

  if (project.repoType === "filesystem") {
    return { kind: "fs" };
  }

  if (project.repoType === "github_pat") {
    if (!project.user.githubTokenEncrypted) {
      throw new MissingPatError(projectId);
    }

    return {
      kind: "pat",
      token: decryptToken(project.user.githubTokenEncrypted),
    };
  }

  if (project.repoType === "github_app") {
    if (project.disconnectedAt) {
      return { kind: "disconnected", reason: "source_disconnected" };
    }
    if (!project.installation || project.installation.deletedAt) {
      return { kind: "disconnected", reason: "source_disconnected" };
    }
    // Before the suspension: the project owner cannot unsuspend an installation
    // of another user, only change the source.
    if (project.installation.userId !== project.userId) {
      return { kind: "disconnected", reason: "installation_not_owned" };
    }
    if (project.installation.suspendedAt) {
      return { kind: "disconnected", reason: "installation_suspended" };
    }
    // The token covers the project's repository only. Without a stored id there
    // is no repository to name, and a token on the whole installation is never
    // the fallback. The access check gives the same code.
    if (project.githubRepoId === null) {
      return { kind: "disconnected", reason: "github_repo_changed" };
    }

    const { installationId } = project.installation;
    try {
      const token = await getInstallationToken(installationId, {
        kind: "repository",
        repositoryId: project.githubRepoId,
      });
      return { kind: "app", installationId, token };
    } catch (error) {
      // GitHub refused a token for the repository: it left the installation.
      // The access check answers this refusal with github_access_lost.
      if (!(error instanceof SourceDisconnectedError)) throw error;
      log.warn("[GithubCredentials] No installation token for the project's repository", {
        projectId,
        installationId: String(installationId),
      });
      return { kind: "disconnected", reason: "github_access_lost" };
    }
  }

  throw new MissingInstallationError(projectId);
}

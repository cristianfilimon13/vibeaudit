import type { NextRequest } from "next/server";

import {
  conflict,
  forbidden,
  getAuthSession,
  serverError,
  serviceUnavailable,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import {
  classifyGithubFailure,
  GithubUnavailableError,
} from "@/lib/github/fetch-deadline";
import {
  syncUserInstallationRepositories,
  type CachedInstallationRepository,
} from "@/lib/github/repo-cache";
import { withGithubUserOctokit } from "@/lib/github/user-token";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

function parseCachedRepositories(value: unknown): CachedInstallationRepository[] {
  return Array.isArray(value) ? (value as CachedInstallationRepository[]) : [];
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    const userId = session.user.id;

    const { id } = await params;
    log.apiCall("GitHubInstallationRepositories", "GET", {
      userId,
      installationId: id,
    });

    const installation = await prisma.githubInstallation.findFirst({
      where: { id, userId, deletedAt: null },
      select: { installationId: true, repositories: true, repositoriesSyncedAt: true },
    });
    if (!installation) return forbidden();

    // The list is the user's view of the installation, read with the user's
    // own token. A list never read, or a refresh, asks GitHub; when the token
    // cannot be used the answer is a refusal, never the older list.
    const mustRead =
      req.nextUrl.searchParams.get("refresh") === "1" ||
      installation.repositoriesSyncedAt === null;
    if (!mustRead) {
      return success({
        repositories: parseCachedRepositories(installation.repositories),
      });
    }

    try {
      const read = await withGithubUserOctokit(userId, (octokit) =>
        syncUserInstallationRepositories(installation.installationId, octokit)
      );
      if (!read.ok) return conflict(read.reason);
      return success({ repositories: read.value });
    } catch (error) {
      // GitHub refused the user's token (403 that is not a rate limit, or 404):
      // the user left the organization, or its SAML session is missing. A
      // refusal the picker explains, never the older list.
      const refusal = classifyGithubFailure(error);
      if (refusal === "forbidden" || refusal === "not_found") {
        log.warn("github_installation_repositories_refused", {
          userId,
          installationId: id,
          refusal,
        });
        return conflict("github_access_lost");
      }
      if (!(error instanceof GithubUnavailableError)) throw error;
      log.warn("github_installation_repositories_unavailable", {
        userId,
        installationId: id,
        error: error.message,
      });
      return serviceUnavailable("github_unavailable");
    }
  } catch (error) {
    return serverError(
      error,
      "GET /api/integrations/github/installations/[id]/repositories"
    );
  }
}

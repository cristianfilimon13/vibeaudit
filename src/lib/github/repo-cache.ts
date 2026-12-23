import type { Octokit } from "@octokit/rest";
import type { Prisma } from "@/generated/prisma";

import {
  classifyGithubFailure,
  GithubUnavailableError,
} from "@/lib/github/fetch-deadline";
import { prisma } from "@/lib/prisma";

export interface CachedInstallationRepository {
  id: string;
  nameWithOwner: string;
  defaultBranch: string;
  private: boolean;
}

type OctokitLike = Pick<Octokit, "request"> & {
  paginate?: (
    route: string,
    parameters?: Record<string, unknown>
  ) => Promise<unknown[]>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function mapRepository(value: unknown): CachedInstallationRepository | null {
  const repo = asRecord(value);
  if (!repo) return null;

  const id = repo.id;
  const nameWithOwner = repo.full_name;
  const defaultBranch = repo.default_branch;
  const isPrivate = repo.private;

  if (
    (typeof id !== "number" && typeof id !== "string") ||
    typeof nameWithOwner !== "string" ||
    typeof defaultBranch !== "string" ||
    typeof isPrivate !== "boolean"
  ) {
    return null;
  }

  return {
    id: String(id),
    nameWithOwner,
    defaultBranch,
    private: isPrivate,
  };
}

/**
 * A failed GitHub read that says nothing about access (deadline, transport,
 * 5xx, rate limit) leaves as `GithubUnavailableError`. Octokit wraps a failed
 * transport in a RequestError with status 500, so the caller would otherwise
 * see a plain server error. A 401 stays as it is, for the user-token retry; a
 * 403, a 404 and any error that is not a GitHub answer stay as they are too.
 */
export function asGithubUnavailable(error: unknown): unknown {
  if (error instanceof GithubUnavailableError) return error;
  const answeredWithStatus =
    typeof error === "object" &&
    error !== null &&
    typeof (error as { status?: unknown }).status === "number";
  if (!answeredWithStatus || classifyGithubFailure(error) !== "unavailable") return error;
  return new GithubUnavailableError(
    error instanceof Error ? error.message : "GitHub could not answer",
    { cause: error }
  );
}

/**
 * The repositories of one installation as the user's token sees them: the
 * intersection of the user's access and the installation's, never the whole
 * installation. Throws `GithubUnavailableError` when GitHub cannot answer.
 */
export async function fetchUserInstallationRepositories(
  octokit: OctokitLike,
  installationId: bigint
): Promise<CachedInstallationRepository[]> {
  const parameters = { installation_id: Number(installationId), per_page: 100 };
  try {
    if (typeof octokit.paginate === "function") {
      const repos = await octokit.paginate(
        "GET /user/installations/{installation_id}/repositories",
        parameters
      );
      return repos.map(mapRepository).filter((repo) => repo !== null);
    }

    const response = await octokit.request(
      "GET /user/installations/{installation_id}/repositories",
      parameters
    );
    const data = asRecord(response.data);
    const repos = Array.isArray(data?.repositories) ? data.repositories : [];
    return repos.map(mapRepository).filter((repo) => repo !== null);
  } catch (error) {
    throw asGithubUnavailable(error);
  }
}

/** Reads the user's view of the installation's repositories and stores it on the row. */
export async function syncUserInstallationRepositories(
  installationId: bigint,
  octokit: OctokitLike
): Promise<CachedInstallationRepository[]> {
  const repositories = await fetchUserInstallationRepositories(octokit, installationId);
  await prisma.githubInstallation.update({
    where: { installationId },
    data: {
      repositories: repositories as unknown as Prisma.InputJsonValue,
      repositoriesSyncedAt: new Date(),
    },
  });
  return repositories;
}

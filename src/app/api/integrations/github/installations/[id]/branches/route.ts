import type { NextRequest } from "next/server";
import { z } from "zod";

import {
  badRequest,
  forbidden,
  getAuthSession,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { withInstallationAuth } from "@/lib/github/app-client";
import type { CachedInstallationRepository } from "@/lib/github/repo-cache";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

const branchQuerySchema = z.object({
  repoFullName: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
});

interface BranchResult {
  name: string;
  sha: string | null;
  protected: boolean;
}

function parseCachedRepositories(value: unknown): CachedInstallationRepository[] {
  return Array.isArray(value) ? (value as CachedInstallationRepository[]) : [];
}

function parseBranch(value: unknown): (BranchResult & { date: string }) | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const branch = value as Record<string, unknown>;
  const commit =
    branch.commit && typeof branch.commit === "object" && !Array.isArray(branch.commit)
      ? (branch.commit as Record<string, unknown>)
      : {};
  const nestedCommit =
    commit.commit && typeof commit.commit === "object" && !Array.isArray(commit.commit)
      ? (commit.commit as Record<string, unknown>)
      : {};
  const committer =
    nestedCommit.committer &&
    typeof nestedCommit.committer === "object" &&
    !Array.isArray(nestedCommit.committer)
      ? (nestedCommit.committer as Record<string, unknown>)
      : {};

  if (typeof branch.name !== "string") return null;

  return {
    name: branch.name,
    sha: typeof commit.sha === "string" ? commit.sha : null,
    protected: typeof branch.protected === "boolean" ? branch.protected : false,
    date: typeof committer.date === "string" ? committer.date : "",
  };
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const parsed = branchQuerySchema.safeParse({
      repoFullName: req.nextUrl.searchParams.get("repoFullName"),
    });
    if (!parsed.success) {
      return badRequest("Invalid query", parsed.error.flatten().fieldErrors);
    }

    const { id } = await params;
    log.apiCall("GitHubInstallationBranches", "GET", {
      userId: session.user.id,
      installationId: id,
      repoFullName: parsed.data.repoFullName,
    });

    const installation = await prisma.githubInstallation.findFirst({
      where: { id, userId: session.user.id, deletedAt: null },
      select: { installationId: true, repositories: true },
    });
    if (!installation) return forbidden();

    const repositories = parseCachedRepositories(installation.repositories);
    const match = repositories.find(
      (repo) => repo.nameWithOwner === parsed.data.repoFullName
    );
    if (!match) {
      return forbidden("Repository is not available to this installation");
    }

    const [owner, repo] = parsed.data.repoFullName.split("/");
    // The token covers this repository only, read-only.
    const response = await withInstallationAuth(
      installation.installationId,
      { kind: "repository", repositoryId: BigInt(match.id) },
      (octokit) =>
        octokit.repos.listBranches({
          owner,
          repo,
          per_page: 100,
        })
    );
    const branches = (Array.isArray(response.data) ? response.data : [])
      .map(parseBranch)
      .filter((branch) => branch !== null)
      .sort((a, b) => b.date.localeCompare(a.date))
      .map((branch) => ({
        name: branch.name,
        sha: branch.sha,
        protected: branch.protected,
      }));

    return success({ branches });
  } catch (error) {
    return serverError(
      error,
      "GET /api/integrations/github/installations/[id]/branches"
    );
  }
}

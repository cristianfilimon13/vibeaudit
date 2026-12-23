import { NextRequest, NextResponse } from "next/server";
import {
  getAuthSession,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { decryptToken } from "@/lib/crypto/token-encryption";
import { discoverGitHubRepos } from "@/lib/github/repo-discovery";

export async function GET(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { githubTokenEncrypted: true },
    });
    if (!user?.githubTokenEncrypted) {
      return NextResponse.json(
        { error: "No GitHub token configured", code: "NO_GITHUB_TOKEN" },
        { status: 400 }
      );
    }

    const { searchParams } = request.nextUrl;
    const page = Number.parseInt(searchParams.get("page") ?? "1", 10);
    const includeArchived = searchParams.get("includeArchived") === "true";
    const payload = await discoverGitHubRepos(session.user.id, {
      pat: decryptToken(user.githubTokenEncrypted),
      org: searchParams.get("org"),
      q: searchParams.get("q"),
      page: Number.isNaN(page) ? 1 : page,
      includeArchived,
    });

    log.debug("[Projects] GitHub repos discovered", { userId: session.user.id });
    return success(payload);
  } catch (error) {
    return serverError(error, "GET /api/projects/discover/github");
  }
}

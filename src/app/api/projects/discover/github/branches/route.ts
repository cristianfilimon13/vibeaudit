import { NextRequest, NextResponse } from "next/server";
import {
  badRequest,
  getAuthSession,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { decryptToken } from "@/lib/crypto/token-encryption";
import { discoverGitHubBranches } from "@/lib/github/branch-discovery";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { GITHUB_URL_REGEX } from "@/lib/schemas/project";

export async function GET(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const url = request.nextUrl.searchParams.get("url")?.trim();
    if (!url || !GITHUB_URL_REGEX.test(url)) {
      return badRequest("Validation failed", {
        fieldErrors: { url: ["Must be a GitHub URL"] },
      });
    }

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

    const payload = await discoverGitHubBranches(session.user.id, {
      url,
      pat: decryptToken(user.githubTokenEncrypted),
    });
    return success(payload);
  } catch (error) {
    log.warn("[Projects] GitHub branch discovery failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return serverError(error, "GET /api/projects/discover/github/branches");
  }
}

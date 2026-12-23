import { NextRequest, NextResponse } from "next/server";
import {
  badRequest,
  getAuthSession,
  parseBody,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { decryptToken } from "@/lib/crypto/token-encryption";
import { repoDetectSchema } from "@/lib/schemas/repo-detect";
import { detectRepository } from "@/lib/redesign/repo-detect";

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const body = await parseBody(request);
    if ("error" in body) return body.error;

    const parsed = repoDetectSchema.safeParse(body.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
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
    const pat = decryptToken(user.githubTokenEncrypted);

    const result = await detectRepository(parsed.data, pat);
    log.apiCall("Projects", "POST /api/projects/discover/detect", { userId: session.user.id });
    return success(result);
  } catch (error) {
    return serverError(error, "POST /api/projects/discover/detect");
  }
}

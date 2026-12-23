import { NextRequest, NextResponse } from "next/server";
import {
  badRequest,
  getAuthSession,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import {
  assertFilesystemRepoAllowed,
  FilesystemDisabledError,
} from "@/lib/audit/tools/path-guard";
import { log } from "@/lib/logger";
import { listFsSourceBranches, savableFsSourceBranches } from "@/lib/repo/fs-branches";
import { z } from "zod";

/**
 * The local branches of a folder, for the Branch field of the new-project
 * Filesystem step. The folder passes the same bounds as project creation
 * (`assertFilesystemRepoAllowed`), so it lists only folders a user may already
 * create a project from. It returns branch names only and reads no database row.
 */

const querySchema = z.object({
  // No trim: the path must reach the guard byte for byte, like on project create.
  path: z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => value.startsWith("/"), "path must be absolute")
    .refine((value) => !value.includes("\0"), "path must not contain NUL bytes"),
});

export async function GET(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const parsed = querySchema.safeParse({
      path: request.nextUrl.searchParams.get("path") ?? undefined,
    });
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    let sourcePath: string;
    try {
      sourcePath = await assertFilesystemRepoAllowed(parsed.data.path);
    } catch (error) {
      if (error instanceof FilesystemDisabledError) {
        return NextResponse.json(
          { error: "filesystem_disabled", code: "filesystem_disabled" },
          { status: 403 }
        );
      }
      log.warn("[Projects] Filesystem branch listing refused the path", {
        userId: session.user.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return NextResponse.json(
        { error: "invalid_filesystem_repo_path", code: "invalid_filesystem_repo_path" },
        { status: 400 }
      );
    }

    const result = savableFsSourceBranches(await listFsSourceBranches(sourcePath));
    log.apiCall("Projects", "GET /api/projects/discover/filesystem/branches", {
      userId: session.user.id,
      isGitRepo: result.isGitRepo,
      count: result.branches.length,
    });
    return success(result);
  } catch (error) {
    return serverError(error, "GET /api/projects/discover/filesystem/branches");
  }
}

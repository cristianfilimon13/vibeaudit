import { NextRequest, NextResponse } from "next/server";
import {
  badRequest,
  getAuthSession,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { browseFilesystem, FsBrowseError, type FsBrowseErrorCode } from "@/lib/repo/fs-browse";
import { fsBrowseQuerySchema } from "@/lib/schemas/fs-browse";

/**
 * Lists the subfolders of one folder inside FS_PROJECT_ROOT for the
 * new-project Filesystem step. Every signed-in user may call it: any user can
 * already create a filesystem project from any path inside the root, so the
 * folder names are no new exposure. It reads no database row.
 */

const ERROR_STATUS: Record<FsBrowseErrorCode, number> = {
  filesystem_disabled: 403,
  no_root: 403,
  root_missing: 409,
  outside_root: 403,
  not_found: 404,
  not_a_directory: 400,
  not_readable: 403,
};

export async function GET(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const parsed = fsBrowseQuerySchema.safeParse({
      path: request.nextUrl.searchParams.get("path") ?? undefined,
    });
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    try {
      const listing = await browseFilesystem(parsed.data.path);
      log.apiCall("Projects", "GET /api/projects/discover/filesystem", {
        userId: session.user.id,
      });
      return success(listing);
    } catch (error) {
      if (error instanceof FsBrowseError) {
        return NextResponse.json(
          { error: error.code, code: error.code },
          { status: ERROR_STATUS[error.code] },
        );
      }
      throw error;
    }
  } catch (error) {
    return serverError(error, "GET /api/projects/discover/filesystem");
  }
}

import type { NextRequest } from "next/server";
import { z } from "zod";

import {
  badRequest,
  conflict,
  forbidden,
  getAuthSession,
  parseBody,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { sessionCookieNames } from "@/lib/auth/cookie-names";
import { isGithubAppEnabled } from "@/lib/env";
import {
  MANIFEST_FLOW_MAX_AGE_SECONDS,
  buildGithubAppManifest,
  buildManifestActionUrl,
  createManifestState,
  getInstanceUrl,
  githubOrgLoginSchema,
} from "@/lib/github/app-manifest";
import { log } from "@/lib/logger";

export const runtime = "nodejs";

const startSchema = z.object({
  // Blank = the admin's personal account.
  org: z.union([z.literal(""), githubOrgLoginSchema]).optional(),
});

// Starts the GitHub App Manifest flow: returns the GitHub form action and the
// manifest, and pins the anti-CSRF state in a cookie that the result page
// (/settings/github-app) checks. That page is a Server Component and cannot
// delete the cookie, so it lives until the flow expires.
export async function POST(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");
    if (isGithubAppEnabled()) {
      return conflict("A GitHub App is already configured on this instance");
    }

    const body = await parseBody(request);
    if ("error" in body) return body.error;

    const parsed = startSchema.safeParse(body.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const org = parsed.data.org || undefined;
    const instanceUrl = getInstanceUrl();
    const cookieNames = sessionCookieNames(instanceUrl);
    const state = createManifestState();

    const response = success({
      action: buildManifestActionUrl(state, org),
      manifest: buildGithubAppManifest(instanceUrl),
    });
    // On https the name has the `__Host-` prefix, which the browser accepts
    // only with Secure, Path=/ and no Domain.
    response.cookies.set(cookieNames.manifestState, state, {
      httpOnly: true,
      // Lax: GitHub's redirect back is a top-level GET, which still carries it.
      sameSite: "lax",
      // Same https rule as the session cookies (case-insensitive scheme).
      secure: cookieNames.secure,
      path: "/",
      maxAge: MANIFEST_FLOW_MAX_AGE_SECONDS,
    });

    log.info("[GithubAppManifest] Manifest flow started", {
      userId: session.user.id,
      owner: org ? "organization" : "personal",
    });

    return response;
  } catch (error) {
    return serverError(error, "POST /api/integrations/github/manifest");
  }
}

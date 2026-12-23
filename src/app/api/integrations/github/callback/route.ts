import { NextResponse, type NextRequest } from "next/server";

import {
  badRequest,
  getAuthSession,
  serverError,
  unauthorized,
} from "@/lib/api/helpers";
import { sameOriginPath } from "@/lib/auth/login-destination";
import { getInstanceUrl } from "@/lib/github/app-manifest";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import {
  reconcileInstallationsForUser,
  type ReconcileInstallationsResult,
} from "@/lib/github/installation-sync";
import type { GithubUserTokenFailure } from "@/lib/github/user-token";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";

// GitHub sends the browser here after an App install, with the installation id
// and the `state` of the install link. The id alone proves nothing: anyone can
// type it. The proof is the user's own token: the reconcile reads
// `GET /user/installations` with it and claims each installation the user sees,
// except one that another user already owns. The callback then reads the row
// the reconcile left and writes nothing itself. A refusal goes to the
// Integrations tab of Settings as a code, not as JSON in a browser tab.
//
// Every redirect goes to the URL users open (`getInstanceUrl`), never to the
// origin of the request: behind a reverse proxy that origin is the internal
// address the app listens on.

type CallbackRefusal =
  | GithubUserTokenFailure
  | "github_unavailable"
  | "installation_not_visible"
  | "installation_owned";

const DEFAULT_DESTINATION = "/dashboard";

function parseInstallationId(value: string | null): bigint | null {
  if (!value || !/^\d+$/.test(value)) return null;
  return BigInt(value);
}

function refuse(
  origin: string,
  code: CallbackRefusal,
  meta: Record<string, unknown>
): NextResponse {
  log.warn("github_callback_refused", { ...meta, code });
  const url = new URL("/settings", origin);
  url.searchParams.set("github", code);
  url.hash = "integrations";
  return NextResponse.redirect(url);
}

export async function GET(req: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    const userId = session.user.id;

    const installationId = parseInstallationId(
      req.nextUrl.searchParams.get("installation_id")
    );
    if (installationId === null) {
      return badRequest("Missing or invalid installation_id");
    }
    const meta = { userId, installationId: installationId.toString() };
    const origin = new URL(getInstanceUrl()).origin;

    let reconciled: ReconcileInstallationsResult;
    try {
      reconciled = await reconcileInstallationsForUser(userId);
    } catch (error) {
      if (!(error instanceof GithubUnavailableError)) throw error;
      return refuse(origin, "github_unavailable", { ...meta, error: error.message });
    }
    if (!reconciled.ok) {
      // GitHub refused the user's installation list: the user's account cannot
      // see the installation, which is what `installation_not_visible` says.
      const code =
        reconciled.reason === "github_access_lost" ? "installation_not_visible" : reconciled.reason;
      return refuse(origin, code, { ...meta, reason: reconciled.reason });
    }

    // Soft-deleted rows count too: a row stays with its owner after a removal.
    const row = await prisma.githubInstallation.findUnique({
      where: { installationId },
      select: { userId: true, deletedAt: true },
    });
    if (row && row.userId !== userId) {
      // Only a user whose GitHub account sees the installation learns that
      // another user owns it. For anyone else the id answers like an unknown
      // one, so a typed id says nothing about the rows of this instance.
      const seen = reconciled.visibleInstallationIds.includes(installationId);
      return refuse(origin, seen ? "installation_owned" : "installation_not_visible", {
        ...meta,
        ownerUserId: row.userId,
      });
    }
    if (!row || row.deletedAt !== null) {
      return refuse(origin, "installation_not_visible", meta);
    }

    const state = req.nextUrl.searchParams.get("state");
    const destination =
      (state ? sameOriginPath(state, origin) : null) ?? DEFAULT_DESTINATION;
    return NextResponse.redirect(new URL(destination, origin));
  } catch (error) {
    return serverError(error, "GET /api/integrations/github/callback");
  }
}

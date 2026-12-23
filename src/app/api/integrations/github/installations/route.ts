import {
  getAuthSession,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { isGithubAppEnabled } from "@/lib/env";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import { reconcileInstallationsForUser } from "@/lib/github/installation-sync";
import { serializeGithubInstallations } from "@/lib/github/installation-serialization";
import {
  getGithubAccountState,
  type GithubAccountState,
  type GithubUserTokenFailure,
} from "@/lib/github/user-token";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

const ACCOUNT_STATE_OF_FAILURE: Record<GithubUserTokenFailure, GithubAccountState> = {
  github_not_linked: "not_linked",
  github_reauth_required: "reauth_required",
};

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    const userId = session.user.id;

    log.apiCall("GitHubInstallations", "GET", { userId });

    let installations = await prisma.githubInstallation.findMany({
      where: { userId, deletedAt: null },
      orderBy: { createdAt: "asc" },
      take: 100,
    });
    let skippedOwnedByOther = 0;
    let githubAccount: GithubAccountState | null = null;

    // Reconcile asks GitHub for the user's installations. With the App off
    // there is nothing to ask: serve the local rows only. A reconcile that
    // cannot run leaves the local list as it is; the page still loads.
    if (installations.length === 0 && isGithubAppEnabled()) {
      try {
        const reconciled = await reconcileInstallationsForUser(userId);
        if (reconciled.ok) {
          installations = reconciled.installations;
          skippedOwnedByOther = reconciled.skippedOwnedByOther;
        } else if (reconciled.reason !== "github_access_lost") {
          // The token read already knows what the account needs, including a
          // stored token the instance can no longer decrypt.
          githubAccount = ACCOUNT_STATE_OF_FAILURE[reconciled.reason];
        }
        // GitHub refused the installation list (`github_access_lost`): like a
        // GitHub that cannot answer, the local list stays as it is.
      } catch (error) {
        if (!(error instanceof GithubUnavailableError)) throw error;
        log.warn("github_installations_reconcile_unavailable", {
          userId,
          error: error.message,
        });
      }
    }

    return success({
      installations: serializeGithubInstallations(installations),
      githubAccount: githubAccount ?? (await getGithubAccountState(userId)),
      skippedOwnedByOther,
    });
  } catch (error) {
    return serverError(error, "GET /api/integrations/github/installations");
  }
}

import {
  conflict,
  getAuthSession,
  serverError,
  serviceUnavailable,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import { serializeGithubInstallations } from "@/lib/github/installation-serialization";
import {
  reconcileInstallationsForUser,
  type ReconcileInstallationsResult,
} from "@/lib/github/installation-sync";
import { log } from "@/lib/logger";

export async function POST() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    const userId = session.user.id;

    log.apiCall("GitHubInstallations", "POST sync", { userId });

    let reconciled: ReconcileInstallationsResult;
    try {
      reconciled = await reconcileInstallationsForUser(userId);
    } catch (error) {
      if (!(error instanceof GithubUnavailableError)) throw error;
      log.warn("github_installations_sync_unavailable", {
        userId,
        error: error.message,
      });
      return serviceUnavailable("github_unavailable");
    }
    if (!reconciled.ok) return conflict(reconciled.reason);

    return success({
      installations: serializeGithubInstallations(reconciled.installations),
      skippedOwnedByOther: reconciled.skippedOwnedByOther,
    });
  } catch (error) {
    return serverError(
      error,
      "POST /api/integrations/github/installations/sync"
    );
  }
}

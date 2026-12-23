import {
  getAuthSession,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { listConnectedAccounts } from "@/lib/auth/connected-accounts";
import { log } from "@/lib/logger";

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    log.apiCall("ConnectedAccounts", "GET", { userId: session.user.id });

    const accounts = await listConnectedAccounts(session.user.id);
    return success({ accounts });
  } catch (error) {
    return serverError(error, "GET /api/auth/connected-accounts");
  }
}

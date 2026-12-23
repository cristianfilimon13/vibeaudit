import { NextRequest } from "next/server";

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
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { clearEmailSettings, saveEmailSettings } from "@/lib/notifications/email-config";
import { emailSettingsSchema } from "@/lib/schemas/email-settings";

// The super-admin turns the instance email on from Settings → Integrations.
// The key goes in encrypted (src/lib/notifications/email-config.ts) and comes
// back only masked.

async function guard() {
  const session = await getAuthSession();
  if (!session) return { error: unauthorized() };
  if (!session.user.isSuperAdmin) return { error: forbidden("Super-admin required") };

  const limited = await enforceUserRateLimit(session.user.id, "credential", {
    windowMs: 60_000,
    maxRequests: validateEnv().RATE_LIMIT_CREDENTIAL_PER_MIN,
  });
  if (limited) return { error: limited };
  return { session };
}

export async function PUT(request: NextRequest) {
  try {
    const guarded = await guard();
    if ("error" in guarded) return guarded.error;

    const body = await parseBody(request);
    if ("error" in body) return body.error;

    const parsed = emailSettingsSchema.safeParse(body.data);
    if (!parsed.success) {
      return badRequest(
        parsed.error.issues[0]?.message ?? "Validation failed",
        parsed.error.flatten()
      );
    }

    const result = await saveEmailSettings(parsed.data);
    if (!result.ok && result.error === "conflict") {
      return conflict(
        "The email settings changed while you saved. Reload the page and try again."
      );
    }
    if (!result.ok) {
      return badRequest("Paste the Resend API key. No key is saved here yet.");
    }

    log.apiCall("Admin", "PUT /api/admin/email", {
      userId: guarded.session.user.id,
      source: result.setup.source,
    });
    return success(result.setup);
  } catch (error) {
    return serverError(error, "PUT /api/admin/email");
  }
}

export async function DELETE() {
  try {
    const guarded = await guard();
    if ("error" in guarded) return guarded.error;

    const setup = await clearEmailSettings();

    log.apiCall("Admin", "DELETE /api/admin/email", {
      userId: guarded.session.user.id,
      source: setup.source,
    });
    return success(setup);
  } catch (error) {
    return serverError(error, "DELETE /api/admin/email");
  }
}

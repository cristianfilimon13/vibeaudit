import {
  badRequest,
  forbidden,
  getAuthSession,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { sendEmail } from "@/lib/notifications/email";

// "Send test email" on the Email card. Save does not verify the key: a Resend
// "sending access" key can call no endpoint but send. This send is the check.
const TEST_EMAIL = {
  subject: "VibeAudit test email",
  text: "This is a test email from your VibeAudit instance. Email works: audit run emails will reach you.",
  html: "<p>This is a test email from your VibeAudit instance.</p><p>Email works: audit run emails will reach you.</p>",
};

export async function POST() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

    const limited = await enforceUserRateLimit(session.user.id, "credential", {
      windowMs: 60_000,
      maxRequests: validateEnv().RATE_LIMIT_CREDENTIAL_PER_MIN,
    });
    if (limited) return limited;

    const to = session.user.email;
    if (!to) return badRequest("Your account has no email address to send the test to.");

    const result = await sendEmail({ to, ...TEST_EMAIL });
    if (result.skipped) {
      return badRequest("Email is off. Save a Resend API key first.");
    }
    if (!result.ok) {
      return badRequest(`Resend did not send the test email: ${result.error}`);
    }

    log.apiCall("Admin", "POST /api/admin/email/test", { userId: session.user.id });
    return success({ to });
  } catch (error) {
    return serverError(error, "POST /api/admin/email/test");
  }
}

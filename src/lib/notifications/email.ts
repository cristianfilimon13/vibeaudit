import { Resend } from "resend";
import { log } from "@/lib/logger";
import { resolveEmailConfig } from "@/lib/notifications/email-config";
import { hashEmailForLogs } from "@/lib/privacy";

export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
}

// One client for the key in use. The super-admin can change the key from
// Settings while the process runs, so a new key gets a new client.
let resendClient: { apiKey: string; client: Resend } | null = null;

function getResendClient(apiKey: string): Resend {
  if (resendClient?.apiKey !== apiKey) {
    resendClient = { apiKey, client: new Resend(apiKey) };
  }
  return resendClient.client;
}

export async function sendEmail(input: SendEmailInput) {
  // Settings first, then the env file (src/lib/notifications/email-config.ts).
  const config = await resolveEmailConfig();

  if (!config) {
    log.info("[Notifications] Email skipped; no Resend API key in Settings or in the env file", {
      to: hashEmailForLogs(input.to),
      subject: input.subject,
    });
    return { skipped: true as const };
  }

  const resend = getResendClient(config.apiKey);
  const { data, error } = await resend.emails.send({
    from: config.sender,
    to: input.to,
    subject: input.subject,
    html: input.html,
    text: input.text,
  });

  // Resend resolves (does not throw) on API-level failures — a non-null `error`
  // means the message was NOT delivered. Surface it so callers can react.
  if (error) {
    const message =
      typeof error === "object" && error !== null && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);
    log.error("[Notifications] Email delivery failed", {
      to: hashEmailForLogs(input.to),
      subject: input.subject,
      error: message,
    });
    return { skipped: false as const, ok: false as const, error: message };
  }

  return { skipped: false as const, ok: true as const, id: data?.id ?? null };
}

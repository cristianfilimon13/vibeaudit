import { z } from "zod";

import { isPlaceholderSender, isValidSender } from "@/lib/notifications/email-setup";

// An empty key field keeps the saved key: the super-admin can change only the
// sender (src/lib/notifications/email-config.ts → saveEmailSettings).
const emptyToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

export const emailSettingsSchema = z.object({
  apiKey: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .min(10, "The Resend API key looks too short")
      .max(200, "The Resend API key is too long")
      .refine((value) => value.startsWith("re_"), "A Resend API key starts with 're_'")
      // The key goes into the Authorization header. Printable ASCII only: a
      // line break there makes Headers throw an error that quotes the whole key.
      .refine(
        (value) => /^[\x21-\x7E]+$/.test(value),
        "The Resend API key has a space or a line break in it. Copy it again from Resend."
      )
      .optional()
  ),
  sender: z
    .string()
    .trim()
    .min(1, "Add a sender")
    .max(320, "The sender is too long")
    .refine(isValidSender, "Use a sender like VibeAudit <audits@mail.your-domain.com>")
    .refine(
      (value) => !isPlaceholderSender(value),
      "Use a sender on a domain you verified in Resend. Resend rejects every send from example.com."
    ),
});

export type EmailSettingsInput = z.infer<typeof emailSettingsSchema>;

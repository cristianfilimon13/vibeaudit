import { z } from "zod";

import {
  decryptInstanceSecret,
  encryptInstanceSecret,
} from "@/lib/crypto/instance-secret-encryption";
import { validateEnv, type Env } from "@/lib/env";
import { log } from "@/lib/logger";
import {
  isPlaceholderSender,
  maskResendKey,
  type EmailKeySource,
  type EmailSetup,
} from "@/lib/notifications/email-setup";
import { prisma } from "@/lib/prisma";

// The instance email config. The super-admin saves the Resend key and the
// sender in Settings → Integrations (one `app_settings` row, the key
// encrypted). A saved config wins over the env file; the env file
// (RESEND_API_KEY, EMAIL_FROM) stays the fallback. sendEmail reads it on every
// send, so a change applies with no restart, in the web app and in the worker.
export const EMAIL_SETTING_KEY = "email.resend";

const storedEmailSettingSchema = z.object({
  apiKeyEncrypted: z.string().min(1),
  sender: z.string().min(1),
});

type StoredEmailSetting = z.infer<typeof storedEmailSettingSchema>;

type SavedEmailSettings =
  | { state: "none" }
  | { state: "unreadable" }
  | ({ state: "readable"; apiKey: string } & StoredEmailSetting);

export interface ResolvedEmailConfig {
  apiKey: string;
  sender: string;
  source: EmailKeySource;
}

export type SaveEmailSettingsResult =
  | { ok: true; setup: EmailSetup }
  // missing_key: a sender-only save with no saved key the server can read.
  // conflict: the saved key changed or went away while the save ran.
  | { ok: false; error: "missing_key" | "conflict" };

async function readSavedEmailSettings(): Promise<SavedEmailSettings> {
  const row = await prisma.appSetting.findUnique({
    where: { key: EMAIL_SETTING_KEY },
    select: { value: true },
  });
  if (!row) return { state: "none" };

  const parsed = storedEmailSettingSchema.safeParse(row.value);
  if (!parsed.success) {
    log.error("[Email] The saved email setting has an unknown shape", { key: EMAIL_SETTING_KEY });
    return { state: "unreadable" };
  }

  // A saved key that no longer decrypts is a state the Email card shows, not a
  // crash: email falls back to the env file until the super-admin saves again.
  try {
    return { state: "readable", apiKey: decryptInstanceSecret(parsed.data.apiKeyEncrypted), ...parsed.data };
  } catch (error) {
    log.error("[Email] The saved Resend key cannot be decrypted", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { state: "unreadable" };
  }
}

function resolveFrom(saved: SavedEmailSettings, env: Env): ResolvedEmailConfig | null {
  if (saved.state === "readable") {
    return { apiKey: saved.apiKey, sender: saved.sender, source: "settings" };
  }
  if (env.RESEND_API_KEY) {
    return { apiKey: env.RESEND_API_KEY, sender: env.EMAIL_FROM, source: "env" };
  }
  return null;
}

/** The key and the sender to send with, or `null` while email is off. */
export async function resolveEmailConfig(): Promise<ResolvedEmailConfig | null> {
  return resolveFrom(await readSavedEmailSettings(), validateEnv());
}

/** What the super-admin's Email card shows. The key comes out masked only. */
export async function getEmailSetup(): Promise<EmailSetup> {
  const saved = await readSavedEmailSettings();
  const env = validateEnv();
  const config = resolveFrom(saved, env);
  const sender = config?.sender ?? env.EMAIL_FROM;
  return {
    source: config?.source ?? null,
    maskedKey: config ? maskResendKey(config.apiKey) : null,
    sender,
    senderIsPlaceholder: isPlaceholderSender(sender),
    envKeySet: Boolean(env.RESEND_API_KEY),
    savedKeyUnreadable: saved.state === "unreadable",
  };
}

/**
 * Saves the key and the sender. Without `apiKey`, the saved key stays and only
 * the sender changes; that needs a saved key the server can still read.
 */
export async function saveEmailSettings(input: {
  apiKey?: string;
  sender: string;
}): Promise<SaveEmailSettingsResult> {
  if (input.apiKey) {
    const value: StoredEmailSetting = {
      apiKeyEncrypted: encryptInstanceSecret(input.apiKey),
      sender: input.sender,
    };
    await prisma.appSetting.upsert({
      where: { key: EMAIL_SETTING_KEY },
      create: { key: EMAIL_SETTING_KEY, value },
      update: { value },
    });
    return { ok: true, setup: await getEmailSetup() };
  }

  const saved = await readSavedEmailSettings();
  if (saved.state !== "readable") return { ok: false, error: "missing_key" };

  // Only the sender changes, so the write keeps the key read above. It applies
  // only while the row is still the one read: a key changed or removed in the
  // meantime is never overwritten and never created again.
  const read: StoredEmailSetting = { apiKeyEncrypted: saved.apiKeyEncrypted, sender: saved.sender };
  const { count } = await prisma.appSetting.updateMany({
    where: { key: EMAIL_SETTING_KEY, value: { equals: read } },
    data: { value: { ...read, sender: input.sender } },
  });
  if (count === 0) return { ok: false, error: "conflict" };
  return { ok: true, setup: await getEmailSetup() };
}

/**
 * Deletes the saved key and sender. The row is a secret, not a business
 * entity, so nothing of it stays behind. The env file applies again.
 */
export async function clearEmailSettings(): Promise<EmailSetup> {
  await prisma.appSetting.deleteMany({ where: { key: EMAIL_SETTING_KEY } });
  return getEmailSetup();
}

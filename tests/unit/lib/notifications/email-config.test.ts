import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The super-admin can turn email on from Settings → Integrations. The key and
// the sender saved there win over the env file; the env file stays a fallback.
const mockLogError = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", async () => {
  const { appSettingsStore } = await import("@tests/helpers/app-settings-store");
  return { prisma: { appSetting: appSettingsStore.delegate } };
});
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: mockLogError, debug: vi.fn() },
}));

import { appSettingsStore } from "@tests/helpers/app-settings-store";
import { encryptInstanceSecret } from "@/lib/crypto/instance-secret-encryption";
import {
  EMAIL_SETTING_KEY,
  clearEmailSettings,
  getEmailSetup,
  resolveEmailConfig,
  saveEmailSettings,
} from "@/lib/notifications/email-config";

const ENV_KEY = "re_env_key_1234567890";
const SAVED_KEY = "re_saved_key_abcdefgh";
const ROTATED_KEY = "re_rotated_key_99999999";
const SENDER = "VibeAudit <audits@mail.acme.dev>";
const DEFAULT_SENDER = "VibeAudit <notifications@example.com>";

const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  appSettingsStore.rows.clear();
  process.env = { ...originalEnv };
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
});

afterEach(() => {
  process.env = originalEnv;
});

describe("resolveEmailConfig", () => {
  it("is null while neither Settings nor the env file has a key", async () => {
    expect(await resolveEmailConfig()).toBeNull();
  });

  it("uses the env file when nothing is saved in Settings", async () => {
    process.env.RESEND_API_KEY = ENV_KEY;
    expect(await resolveEmailConfig()).toEqual({
      apiKey: ENV_KEY,
      sender: DEFAULT_SENDER,
      source: "env",
    });
  });

  it("uses the key and the sender saved in Settings over the env file", async () => {
    process.env.RESEND_API_KEY = ENV_KEY;
    process.env.EMAIL_FROM = "Env <env@mail.acme.dev>";
    await saveEmailSettings({ apiKey: SAVED_KEY, sender: SENDER });

    expect(await resolveEmailConfig()).toEqual({
      apiKey: SAVED_KEY,
      sender: SENDER,
      source: "settings",
    });
  });

  it("falls back to the env file and logs when the saved key cannot be decrypted", async () => {
    process.env.RESEND_API_KEY = ENV_KEY;
    appSettingsStore.rows.set(EMAIL_SETTING_KEY, {
      apiKeyEncrypted: "v1:not-a-real-payload",
      sender: SENDER,
    });

    expect(await resolveEmailConfig()).toMatchObject({ apiKey: ENV_KEY, source: "env" });
    expect(mockLogError).toHaveBeenCalledTimes(1);
  });
});

describe("saveEmailSettings", () => {
  it("stores the key encrypted, never in cleartext", async () => {
    await saveEmailSettings({ apiKey: SAVED_KEY, sender: SENDER });

    const stored = JSON.stringify(appSettingsStore.rows.get(EMAIL_SETTING_KEY));
    expect(stored).toContain(SENDER);
    expect(stored).not.toContain(SAVED_KEY);
    expect(stored).not.toContain("abcdefgh");
  });

  it("keeps the saved key when only the sender changes", async () => {
    await saveEmailSettings({ apiKey: SAVED_KEY, sender: SENDER });
    const result = await saveEmailSettings({ sender: "Audits <audits@acme.dev>" });

    expect(result.ok).toBe(true);
    expect(await resolveEmailConfig()).toEqual({
      apiKey: SAVED_KEY,
      sender: "Audits <audits@acme.dev>",
      source: "settings",
    });
  });

  it("refuses a sender-only save while no key is saved", async () => {
    process.env.RESEND_API_KEY = ENV_KEY;
    const result = await saveEmailSettings({ sender: SENDER });

    expect(result).toEqual({ ok: false, error: "missing_key" });
    expect(appSettingsStore.rows.has(EMAIL_SETTING_KEY)).toBe(false);
  });

  // A sender-only save reads the saved key, then writes it back with the new
  // sender. Another request can change the row between the two.
  it("does not overwrite a key changed while a sender-only save runs", async () => {
    await saveEmailSettings({ apiKey: SAVED_KEY, sender: SENDER });
    const rotated = {
      apiKeyEncrypted: encryptInstanceSecret(ROTATED_KEY),
      sender: "Other <other@acme.dev>",
    };
    appSettingsStore.afterNextRead(() => appSettingsStore.rows.set(EMAIL_SETTING_KEY, rotated));

    const result = await saveEmailSettings({ sender: "Audits <audits@acme.dev>" });

    expect(result).toEqual({ ok: false, error: "conflict" });
    expect(await resolveEmailConfig()).toEqual({
      apiKey: ROTATED_KEY,
      sender: "Other <other@acme.dev>",
      source: "settings",
    });
  });

  it("does not bring back a key removed while a sender-only save runs", async () => {
    await saveEmailSettings({ apiKey: SAVED_KEY, sender: SENDER });
    appSettingsStore.afterNextRead(() => appSettingsStore.rows.delete(EMAIL_SETTING_KEY));

    const result = await saveEmailSettings({ sender: "Audits <audits@acme.dev>" });

    expect(result).toEqual({ ok: false, error: "conflict" });
    expect(appSettingsStore.rows.has(EMAIL_SETTING_KEY)).toBe(false);
  });
});

describe("getEmailSetup", () => {
  it("shows email off with the default sender while no key exists", async () => {
    expect(await getEmailSetup()).toEqual({
      source: null,
      maskedKey: null,
      sender: DEFAULT_SENDER,
      senderIsPlaceholder: true,
      envKeySet: false,
      savedKeyUnreadable: false,
    });
  });

  it("shows the env key masked, with its source", async () => {
    process.env.RESEND_API_KEY = ENV_KEY;
    process.env.EMAIL_FROM = SENDER;

    expect(await getEmailSetup()).toEqual({
      source: "env",
      maskedKey: "re_...7890",
      sender: SENDER,
      senderIsPlaceholder: false,
      envKeySet: true,
      savedKeyUnreadable: false,
    });
  });

  it("shows the saved key masked and says the env file also has one", async () => {
    process.env.RESEND_API_KEY = ENV_KEY;
    await saveEmailSettings({ apiKey: SAVED_KEY, sender: SENDER });

    expect(await getEmailSetup()).toEqual({
      source: "settings",
      maskedKey: "re_...efgh",
      sender: SENDER,
      senderIsPlaceholder: false,
      envKeySet: true,
      savedKeyUnreadable: false,
    });
  });

  it("flags a saved key it cannot decrypt", async () => {
    appSettingsStore.rows.set(EMAIL_SETTING_KEY, {
      apiKeyEncrypted: "v1:not-a-real-payload",
      sender: SENDER,
    });

    expect(await getEmailSetup()).toMatchObject({
      source: null,
      savedKeyUnreadable: true,
    });
  });
});

describe("clearEmailSettings", () => {
  it("removes the saved key, so the env file applies again", async () => {
    process.env.RESEND_API_KEY = ENV_KEY;
    await saveEmailSettings({ apiKey: SAVED_KEY, sender: SENDER });

    const setup = await clearEmailSettings();

    expect(appSettingsStore.rows.has(EMAIL_SETTING_KEY)).toBe(false);
    expect(setup).toMatchObject({ source: "env", maskedKey: "re_...7890" });
  });
});

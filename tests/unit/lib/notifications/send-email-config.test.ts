import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// sendEmail reads the email config on every send: a key saved in Settings works
// at once, with no restart.
const mockSend = vi.hoisted(() => vi.fn());

vi.mock("resend", () => ({
  Resend: class {
    private readonly key: string;
    constructor(key: string) {
      this.key = key;
    }
    emails = {
      send: (...args: unknown[]) => mockSend(this.key, ...args),
    };
  },
}));
vi.mock("@/lib/prisma", async () => {
  const { appSettingsStore } = await import("@tests/helpers/app-settings-store");
  return { prisma: { appSetting: appSettingsStore.delegate } };
});
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { appSettingsStore } from "@tests/helpers/app-settings-store";
import { sendEmail } from "@/lib/notifications/email";
import { saveEmailSettings } from "@/lib/notifications/email-config";

const input = { to: "ada@acme.dev", subject: "Subject", html: "<p>Body</p>", text: "Body" };
const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  appSettingsStore.rows.clear();
  process.env = { ...originalEnv };
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  mockSend.mockResolvedValue({ data: { id: "email_1" }, error: null });
});

afterEach(() => {
  process.env = originalEnv;
});

describe("sendEmail — email config", () => {
  it("sends with the key and the sender saved in Settings while the env file has none", async () => {
    await saveEmailSettings({ apiKey: "re_saved_key_3333", sender: "Audits <audits@acme.dev>" });

    const result = await sendEmail(input);

    expect(result).toEqual({ skipped: false, ok: true, id: "email_1" });
    expect(mockSend).toHaveBeenLastCalledWith(
      "re_saved_key_3333",
      expect.objectContaining({ from: "Audits <audits@acme.dev>", to: "ada@acme.dev" })
    );
  });

  it("skips while neither Settings nor the env file has a key", async () => {
    expect(await sendEmail(input)).toEqual({ skipped: true });
    expect(mockSend).not.toHaveBeenCalled();
  });
});

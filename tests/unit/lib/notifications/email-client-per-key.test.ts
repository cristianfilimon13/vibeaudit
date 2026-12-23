import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The super-admin can change the Resend key from Settings while the process
// runs. sendEmail must then send with the new key, not with a client cached for
// the old one.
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

import { sendEmail } from "@/lib/notifications/email";

const input = { to: "ada@acme.dev", subject: "Subject", html: "<p>Body</p>", text: "Body" };
const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...originalEnv };
  mockSend.mockResolvedValue({ data: { id: "email_1" }, error: null });
});

afterEach(() => {
  process.env = originalEnv;
});

describe("sendEmail — one client per key", () => {
  it("sends with a new client after the key changes", async () => {
    process.env.RESEND_API_KEY = "re_first_key_1111";
    await sendEmail(input);
    process.env.RESEND_API_KEY = "re_second_key_2222";
    await sendEmail(input);

    expect(mockSend).toHaveBeenNthCalledWith(1, "re_first_key_1111", expect.anything());
    expect(mockSend).toHaveBeenNthCalledWith(2, "re_second_key_2222", expect.anything());
  });
});

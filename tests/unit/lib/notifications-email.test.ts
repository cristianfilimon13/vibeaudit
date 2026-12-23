import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSend = vi.hoisted(() => vi.fn());

vi.mock("resend", () => ({
  Resend: class {
    emails = { send: (...args: unknown[]) => mockSend(...args) };
  },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    RESEND_API_KEY: "re_test",
    EMAIL_FROM: "VibeAudit <notifications@example.com>",
  }),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

// No key saved in Settings: sendEmail falls back to the env file above.
vi.mock("@/lib/prisma", () => ({
  prisma: { appSetting: { findUnique: async () => null } },
}));

import { sendEmail } from "@/lib/notifications/email";

const input = {
  to: "user@example.com",
  subject: "Subject",
  html: "<p>Body</p>",
  text: "Body",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("sendEmail", () => {
  it("surfaces Resend API errors as ok:false instead of silently succeeding", async () => {
    mockSend.mockResolvedValue({
      data: null,
      error: { name: "validation_error", message: "domain not verified" },
    });

    const result = await sendEmail(input);

    expect(result).toEqual({
      skipped: false,
      ok: false,
      error: "domain not verified",
    });
  });

  it("returns ok:true with the message id on success", async () => {
    mockSend.mockResolvedValue({ data: { id: "email_1" }, error: null });

    const result = await sendEmail(input);

    expect(result).toEqual({ skipped: false, ok: true, id: "email_1" });
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockLogInfo = vi.hoisted(() => vi.fn());
const mockLogError = vi.hoisted(() => vi.fn());
const mockSend = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { info: mockLogInfo, error: mockLogError, debug: vi.fn(), warn: vi.fn() },
}));

let resendApiKey: string | null = null;
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ RESEND_API_KEY: resendApiKey, EMAIL_FROM: "from@example.com" }),
}));

// No key saved in Settings: sendEmail falls back to the env file above.
vi.mock("@/lib/prisma", () => ({
  prisma: { appSetting: { findUnique: async () => null } },
}));

vi.mock("resend", () => ({
  Resend: class {
    emails = { send: (...a: unknown[]) => mockSend(...a) };
  },
}));

import { sendEmail } from "@/lib/notifications/email";
import { hashEmailForLogs } from "@/lib/privacy";

const RAW_EMAIL = "alice@example.com";

beforeEach(() => {
  vi.clearAllMocks();
  resendApiKey = null;
});

function logPayloadsContainRaw(): boolean {
  const calls = [...mockLogInfo.mock.calls, ...mockLogError.mock.calls];
  return calls.some((args) => JSON.stringify(args).includes(RAW_EMAIL));
}

describe("sendEmail — recipient privacy in logs", () => {
  it("logs a 12-char hash, not the raw email, on the skip path", async () => {
    resendApiKey = null; // forces the skipped branch

    const res = await sendEmail({
      to: RAW_EMAIL,
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
    });

    expect(res).toEqual({ skipped: true });
    expect(mockLogInfo).toHaveBeenCalledTimes(1);
    const payload = mockLogInfo.mock.calls[0][1] as { to: string };
    expect(payload.to).toBe(hashEmailForLogs(RAW_EMAIL));
    expect(payload.to).toMatch(/^[0-9a-f]{12}$/);
    expect(logPayloadsContainRaw()).toBe(false);
  });

  it("logs a hash, not the raw email, on the delivery-failure path", async () => {
    resendApiKey = "re_test_key";
    mockSend.mockResolvedValue({ data: null, error: { message: "bounced" } });

    const res = await sendEmail({
      to: RAW_EMAIL,
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
    });

    expect(res).toMatchObject({ ok: false });
    expect(mockLogError).toHaveBeenCalledTimes(1);
    const payload = mockLogError.mock.calls[0][1] as { to: string };
    expect(payload.to).toBe(hashEmailForLogs(RAW_EMAIL));
    expect(logPayloadsContainRaw()).toBe(false);
  });

  it("still sends to the raw email address (only the log is hashed)", async () => {
    resendApiKey = "re_test_key";
    mockSend.mockResolvedValue({ data: { id: "msg-1" }, error: null });

    const res = await sendEmail({
      to: RAW_EMAIL,
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
    });

    expect(res).toMatchObject({ ok: true });
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ to: RAW_EMAIL })
    );
  });
});

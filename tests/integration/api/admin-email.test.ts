import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The super-admin turns email on from Settings → Integrations:
// PUT /api/admin/email saves the Resend key and the sender, DELETE removes
// them, POST /api/admin/email/test sends a test email to the super-admin.
const mockAuth = vi.hoisted(() => vi.fn());
const mockSend = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/prisma", async () => {
  const { appSettingsStore } = await import("@tests/helpers/app-settings-store");
  return { prisma: { appSetting: appSettingsStore.delegate } };
});
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: (...args: unknown[]) => mockSend(...args) };
  },
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn() },
}));

import { appSettingsStore } from "@tests/helpers/app-settings-store";
import { DELETE, PUT } from "@/app/api/admin/email/route";
import { POST as SEND_TEST } from "@/app/api/admin/email/test/route";
import { EMAIL_SETTING_KEY } from "@/lib/notifications/email-config";

const KEY = "re_live_key_abcdefgh";
const SENDER = "VibeAudit <audits@mail.acme.dev>";
const SUPER_ADMIN = { user: { id: "a", email: "admin@acme.dev", isSuperAdmin: true } };
const USER = { user: { id: "u", email: "user@acme.dev", isSuperAdmin: false } };

function put(body: unknown) {
  return PUT(
    new NextRequest("http://localhost/api/admin/email", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  appSettingsStore.rows.clear();
  process.env = { ...originalEnv };
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  mockAuth.mockResolvedValue(SUPER_ADMIN);
  mockSend.mockResolvedValue({ data: { id: "email_1" }, error: null });
});

afterEach(() => {
  process.env = originalEnv;
});

describe("PUT /api/admin/email", () => {
  it("rejects a request without a session", async () => {
    mockAuth.mockResolvedValue(null);
    expect((await put({ apiKey: KEY, sender: SENDER })).status).toBe(401);
  });

  it("rejects a user who is not the super-admin and saves nothing", async () => {
    mockAuth.mockResolvedValue(USER);
    const res = await put({ apiKey: KEY, sender: SENDER });

    expect(res.status).toBe(403);
    expect(appSettingsStore.rows.size).toBe(0);
  });

  it("turns email on and returns only the masked key", async () => {
    const res = await put({ apiKey: KEY, sender: SENDER });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ source: "settings", maskedKey: "re_...efgh", sender: SENDER });
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(JSON.stringify(appSettingsStore.rows.get(EMAIL_SETTING_KEY))).not.toContain(KEY);
  });

  it("rejects a key that is not a Resend key", async () => {
    const res = await put({ apiKey: "sk-ant-not-resend-123", sender: SENDER });
    expect(res.status).toBe(400);
    expect(appSettingsStore.rows.size).toBe(0);
  });

  // The key goes into the Authorization header. A line break there makes the
  // Headers constructor throw an error whose text holds the whole key, and the
  // test route logs that error.
  it.each([
    ["a line break", "re_live_key_abcd\r\nX-Injected: 1"],
    ["a space", "re_live_key abcdefgh"],
    ["a tab", "re_live_key\tabcdefgh"],
    ["a control character", "re_live_key_\u0000abcdefgh"],
  ])("rejects a key with %s in it and saves nothing", async (_case, apiKey) => {
    const res = await put({ apiKey, sender: SENDER });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/space or a line break/);
    expect(appSettingsStore.rows.size).toBe(0);
  });

  it("rejects the example.com sender, because Resend rejects every send from it", async () => {
    const res = await put({ apiKey: KEY, sender: "VibeAudit <notifications@example.com>" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/example\.com/);
  });

  it("rejects a sender that is not an email address", async () => {
    expect((await put({ apiKey: KEY, sender: "VibeAudit" })).status).toBe(400);
  });

  it("asks for the key when nothing is saved yet", async () => {
    const res = await put({ apiKey: "", sender: SENDER });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Resend API key/);
  });

  it("changes only the sender when the key is left empty", async () => {
    await put({ apiKey: KEY, sender: SENDER });
    const res = await put({ apiKey: "", sender: "Audits <audits@acme.dev>" });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      source: "settings",
      maskedKey: "re_...efgh",
      sender: "Audits <audits@acme.dev>",
    });
  });

  it("answers 409 and brings nothing back when the key is removed during a sender-only save", async () => {
    await put({ apiKey: KEY, sender: SENDER });
    appSettingsStore.afterNextRead(() => appSettingsStore.rows.delete(EMAIL_SETTING_KEY));

    const res = await put({ apiKey: "", sender: "Audits <audits@acme.dev>" });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/changed while you saved/);
    expect(appSettingsStore.rows.has(EMAIL_SETTING_KEY)).toBe(false);
  });
});

describe("DELETE /api/admin/email", () => {
  it("removes the saved key and turns email off when the env file has none", async () => {
    await put({ apiKey: KEY, sender: SENDER });
    const res = await DELETE();

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: null, maskedKey: null });
    expect(appSettingsStore.rows.has(EMAIL_SETTING_KEY)).toBe(false);
  });

  it("rejects a user who is not the super-admin", async () => {
    await put({ apiKey: KEY, sender: SENDER });
    mockAuth.mockResolvedValue(USER);

    expect((await DELETE()).status).toBe(403);
    expect(appSettingsStore.rows.has(EMAIL_SETTING_KEY)).toBe(true);
  });
});

describe("POST /api/admin/email/test", () => {
  it("sends a test email from the saved sender to the super-admin", async () => {
    await put({ apiKey: KEY, sender: SENDER });
    const res = await SEND_TEST();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ to: "admin@acme.dev" });
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ from: SENDER, to: "admin@acme.dev" })
    );
  });

  it("says email is off while no key exists", async () => {
    const res = await SEND_TEST();

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/off/i);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("shows the reason when Resend rejects the test email", async () => {
    await put({ apiKey: KEY, sender: SENDER });
    mockSend.mockResolvedValue({
      data: null,
      error: { name: "validation_error", message: "The mail.acme.dev domain is not verified." },
    });

    const res = await SEND_TEST();

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("The mail.acme.dev domain is not verified.");
  });

  it("rejects a user who is not the super-admin", async () => {
    await put({ apiKey: KEY, sender: SENDER });
    mockAuth.mockResolvedValue(USER);

    expect((await SEND_TEST()).status).toBe(403);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

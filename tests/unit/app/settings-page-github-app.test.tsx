import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Settings decides who sees the "Create the GitHub App" card: the super-admin,
// and only while the instance has no GitHub App.
const authMock = vi.hoisted(() => vi.fn());
const AccountTabsStub = vi.hoisted(() => vi.fn(() => null));

vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/components/redesign/account/account-tabs", () => ({
  AccountTabs: AccountTabsStub,
}));
vi.mock("@/lib/prisma", async () => {
  const { appSettingsStore } = await import("@tests/helpers/app-settings-store");
  return { prisma: { appSetting: appSettingsStore.delegate } };
});

import SettingsPage from "@/app/(dashboard)/settings/page";
import { GITHUB_APP_ENV_KEYS } from "@/lib/env";
import { appSettingsStore } from "@tests/helpers/app-settings-store";

function findAccountTabsProps(node: ReactNode): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findAccountTabsProps(child);
      if (found) return found;
    }
    return null;
  }
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (element.type === AccountTabsStub) return element.props as Record<string, unknown>;
  return findAccountTabsProps(element.props?.children);
}

async function accountTabsProps(
  query: Record<string, string | string[] | undefined> = {}
): Promise<Record<string, unknown>> {
  const props = findAccountTabsProps(
    await SettingsPage({ searchParams: Promise.resolve(query) })
  );
  if (!props) throw new Error("AccountTabs not rendered");
  return props;
}

async function canCreateGithubApp(): Promise<unknown> {
  return (await accountTabsProps()).canCreateGithubApp;
}

function configureGithubApp() {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = Buffer.from(
    "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n"
  ).toString("base64");
  process.env.GITHUB_APP_CLIENT_ID = "Iv1.test";
  process.env.GITHUB_APP_CLIENT_SECRET = "secret";
  process.env.GITHUB_APP_WEBHOOK_SECRET = "whsec";
  process.env.GITHUB_APP_SLUG = "vibeaudit-test";
}

const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  appSettingsStore.rows.clear();
  process.env = { ...originalEnv };
  for (const key of GITHUB_APP_ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  process.env = originalEnv;
});

it("only passes the instance engine settings to a super-admin", async () => {
  appSettingsStore.rows.set("audit.codex_cli.model", "custom-model");
  authMock.mockResolvedValue({ user: { id: "a", isSuperAdmin: true } });
  expect((await accountTabsProps()).engineSettings).toMatchObject({
    models: { codex_cli: { model: "custom-model" } },
  });
  authMock.mockResolvedValue({ user: { id: "u", isSuperAdmin: false } });
  expect((await accountTabsProps()).engineSettings).toBeNull();
});

describe("Settings page — GitHub App setup card", () => {
  it("offers the setup to the super-admin of an instance without an App", async () => {
    authMock.mockResolvedValue({ user: { id: "a", isSuperAdmin: true } });
    expect(await canCreateGithubApp()).toBe(true);
  });

  it("does not offer it to a normal user", async () => {
    authMock.mockResolvedValue({ user: { id: "u", isSuperAdmin: false } });
    expect(await canCreateGithubApp()).toBe(false);
  });

  it("does not offer it once the instance has an App", async () => {
    configureGithubApp();
    authMock.mockResolvedValue({ user: { id: "a", isSuperAdmin: true } });
    expect(await canCreateGithubApp()).toBe(false);
  });
});

// The notifications card says when the instance cannot send email. The server
// reads the key; the client gets only the flag.
describe("Settings page — email configured flag", () => {
  beforeEach(() => {
    authMock.mockResolvedValue({
      user: { id: "u", name: "Ada Lovelace", email: "ada@example.com" },
    });
  });

  it("passes emailConfigured: true when RESEND_API_KEY is set", async () => {
    process.env.RESEND_API_KEY = "re_test_key";
    expect((await accountTabsProps()).emailConfigured).toBe(true);
  });

  it("passes emailConfigured: false when RESEND_API_KEY is not set", async () => {
    delete process.env.RESEND_API_KEY;
    expect((await accountTabsProps()).emailConfigured).toBe(false);
  });

  it("passes emailConfigured: true when the super-admin saved a key in Settings", async () => {
    delete process.env.RESEND_API_KEY;
    const { saveEmailSettings } = await import("@/lib/notifications/email-config");
    await saveEmailSettings({ apiKey: "re_saved_key_abcdefgh", sender: "A <a@acme.dev>" });
    expect((await accountTabsProps()).emailConfigured).toBe(true);
  });

  it("passes no name or email: they stay read-only in the page hero", async () => {
    const props = await accountTabsProps();
    expect(props).not.toHaveProperty("userName");
    expect(props).not.toHaveProperty("userEmail");
    expect(Object.keys(props).sort()).toEqual([
      "canCreateGithubApp",
      "emailConfigured",
      "emailSetup",
      "engineSettings",
      "githubAppSlug",
      "githubNotice",
    ]);
  });
});

// The super-admin turns email on from the setup card. Only that user gets the
// card, the sender and the masked key; nobody gets the key itself.
describe("Settings page — email setup", () => {
  it("passes the sender and the masked env key to the super-admin", async () => {
    authMock.mockResolvedValue({ user: { id: "a", isSuperAdmin: true } });
    process.env.RESEND_API_KEY = "re_env_key_1234567890";
    process.env.EMAIL_FROM = "VibeAudit <audits@mail.acme.dev>";
    expect((await accountTabsProps()).emailSetup).toEqual({
      source: "env",
      maskedKey: "re_...7890",
      sender: "VibeAudit <audits@mail.acme.dev>",
      senderIsPlaceholder: false,
      envKeySet: true,
      savedKeyUnreadable: false,
    });
  });

  it("flags the example.com default sender as a placeholder", async () => {
    authMock.mockResolvedValue({ user: { id: "a", isSuperAdmin: true } });
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;
    expect((await accountTabsProps()).emailSetup).toEqual({
      source: null,
      maskedKey: null,
      sender: "VibeAudit <notifications@example.com>",
      senderIsPlaceholder: true,
      envKeySet: false,
      savedKeyUnreadable: false,
    });
  });

  it("passes no email setup to a normal user", async () => {
    authMock.mockResolvedValue({ user: { id: "u", isSuperAdmin: false } });
    process.env.EMAIL_FROM = "VibeAudit <audits@mail.acme.dev>";
    expect((await accountTabsProps()).emailSetup).toBeNull();
  });
});

// GitHub sign-in and the App card read the slug. A slug of only spaces passes
// validateEnv() as "App off", so the page must pass no slug then.
describe("Settings page — GitHub App slug", () => {
  beforeEach(() => {
    authMock.mockResolvedValue({ user: { id: "u", isSuperAdmin: false } });
  });

  it("passes no slug while GITHUB_APP_SLUG is blank", async () => {
    process.env.GITHUB_APP_SLUG = "   ";
    expect((await accountTabsProps()).githubAppSlug).toBeNull();
  });

  it("passes the slug while the App is on", async () => {
    configureGithubApp();
    expect((await accountTabsProps()).githubAppSlug).toBe("vibeaudit-test");
  });
});

// The GitHub install callback refuses by sending the user to
// `/settings?github=<code>#integrations`. Only a known code becomes a notice.
describe("Settings page — GitHub callback notice", () => {
  beforeEach(() => {
    authMock.mockResolvedValue({ user: { id: "u", isSuperAdmin: false } });
  });

  it.each([
    "github_not_linked",
    "github_reauth_required",
    "installation_not_visible",
    "installation_owned",
    "github_unavailable",
  ])("passes the code %s", async (code) => {
    expect((await accountTabsProps({ github: code })).githubNotice).toBe(code);
  });

  it.each([
    { state: "an unknown code", github: "altceva" },
    { state: "no code", github: undefined },
    { state: "a repeated parameter", github: ["installation_owned", "installation_owned"] },
  ])("passes no notice for $state", async ({ github }) => {
    expect((await accountTabsProps({ github })).githubNotice).toBeNull();
  });
});

import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Settings signs the user out through the shared SignOutButton. The old
// `/auth/logout` link pointed at a route that does not exist.
const authMock = vi.hoisted(() => vi.fn());
const AccountTabsStub = vi.hoisted(() => vi.fn(() => null));
const SignOutButtonStub = vi.hoisted(() => vi.fn(() => null));

vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/components/redesign/account/account-tabs", () => ({
  AccountTabs: AccountTabsStub,
}));
vi.mock("@/components/auth/sign-out-button", () => ({
  SignOutButton: SignOutButtonStub,
}));
// The page reads the email setup from app_settings: no key saved there.
vi.mock("@/lib/prisma", () => ({
  prisma: { appSetting: { findUnique: async () => null } },
}));

import SettingsPage from "@/app/(dashboard)/settings/page";

type AnyElement = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function collectElements(node: ReactNode, out: AnyElement[] = []): AnyElement[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const element = node as AnyElement;
  out.push(element);
  collectElements(element.props?.children, out);
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  authMock.mockResolvedValue({
    user: { id: "u", name: "Ada Lovelace", email: "ada@example.com" },
  });
});

describe("Settings page — sign out", () => {
  it("has no link to the missing /auth/logout route", async () => {
    const elements = collectElements(await SettingsPage({ searchParams: Promise.resolve({}) }));

    const logoutLinks = elements.filter((el) => el.props?.href === "/auth/logout");
    expect(logoutLinks).toHaveLength(0);
  });

  it("renders the shared SignOutButton with the outline variant", async () => {
    const elements = collectElements(await SettingsPage({ searchParams: Promise.resolve({}) }));

    const signOutButtons = elements.filter((el) => el.type === SignOutButtonStub);
    expect(signOutButtons).toHaveLength(1);
    expect(signOutButtons[0]!.props).toMatchObject({ variant: "outline" });
  });
});

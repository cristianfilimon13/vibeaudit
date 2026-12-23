/**
 * The auth pages compute isGithubAppEnabled() on the server
 * and pass it to the forms. There are 3 renders: /auth/login twice (the
 * first-account form on an empty instance, the login form after that) and
 * /auth/register once.
 */
import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockIsGithubAppEnabled = vi.hoisted(() => vi.fn());
const mockUserCount = vi.hoisted(() => vi.fn());
const mockIsSignupOpen = vi.hoisted(() => vi.fn());
const LoginFormStub = vi.hoisted(() => vi.fn(() => null));
const RegisterFormStub = vi.hoisted(() => vi.fn(() => null));

vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  isGithubAppEnabled: mockIsGithubAppEnabled,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { user: { count: () => mockUserCount() } },
}));

vi.mock("@/lib/auth/bootstrap-user", () => ({
  isSignupOpen: () => mockIsSignupOpen(),
}));

// The real badge is an async server component that reads cookies().
vi.mock("@/components/auth/last-used-badge", () => ({
  LastUsedBadge: () => null,
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

vi.mock("@/app/auth/login/login-form", () => ({ LoginForm: LoginFormStub }));
vi.mock("@/app/auth/register/register-form", () => ({
  RegisterForm: RegisterFormStub,
}));

import LoginPage from "@/app/auth/login/page";
import RegisterPage from "@/app/auth/register/page";

function findProps(node: ReactNode, type: unknown): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findProps(child, type);
      if (found) return found;
    }
    return null;
  }
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (element.type === type) return element.props as Record<string, unknown>;
  return findProps(element.props?.children, type);
}

async function formProps(
  page: () => Promise<ReactNode>,
  form: unknown
): Promise<Record<string, unknown>> {
  const props = findProps(await page(), form);
  if (!props) throw new Error("form not rendered");
  return props;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockIsSignupOpen.mockResolvedValue(true);
});

describe.each([false, true])("isGithubAppEnabled() = %s", (enabled) => {
  beforeEach(() => {
    mockIsGithubAppEnabled.mockReturnValue(enabled);
  });

  it("reaches the first-account form on /auth/login", async () => {
    mockUserCount.mockResolvedValue(0);

    const props = await formProps(LoginPage, RegisterFormStub);

    expect(props.mode).toBe("first-account");
    expect(props.githubEnabled).toBe(enabled);
  });

  it("reaches the login form on /auth/login", async () => {
    mockUserCount.mockResolvedValue(1);

    const props = await formProps(LoginPage, LoginFormStub);

    expect(props.githubEnabled).toBe(enabled);
  });

  it("reaches the register form on /auth/register", async () => {
    mockUserCount.mockResolvedValue(1);

    const props = await formProps(RegisterPage, RegisterFormStub);

    expect(props.mode).toBeUndefined();
    expect(props.githubEnabled).toBe(enabled);
  });
});

// The Suspense fallback of the sign-in page was a bare pulse block, silent to a
// screen reader.
describe("/auth/login Suspense fallback", () => {
  it("announces that the sign-in form is loading", async () => {
    const { Suspense } = await import("react");
    const { render, screen } = await import("@testing-library/react");
    mockIsGithubAppEnabled.mockReturnValue(false);
    mockUserCount.mockResolvedValue(1);

    const props = findProps(await LoginPage(), Suspense);
    if (!props) throw new Error("Suspense not rendered");
    render(props.fallback as ReactElement);

    expect(screen.getByRole("status")).toHaveTextContent("Loading sign-in form");
  });
});

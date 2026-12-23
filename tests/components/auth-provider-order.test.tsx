import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSignIn = vi.hoisted(() => vi.fn());
const mockPush = vi.hoisted(() => vi.fn());

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => ({ get: () => null }),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import { LoginForm } from "@/app/auth/login/login-form";
import { RegisterForm } from "@/app/auth/register/register-form";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("auth provider ordering", () => {
  it("puts GitHub first and credentials last on login", () => {
    render(
      <LoginForm
        githubEnabled
        githubBadge={<span>Last used</span>}
        credentialsBadge={<span>Last used</span>}
      />
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveTextContent("Continue with GitHub");
    expect(buttons[1]).toHaveTextContent("Sign in");
    expect(screen.getByText("or")).toBeInTheDocument();
    expect(within(screen.getByText("Email").parentElement!).getByText("Last used"))
      .toBeInTheDocument();
  });

  it("puts GitHub first and credentials last on register", () => {
    render(
      <RegisterForm
        githubEnabled
        githubBadge={<span>Last used</span>}
        credentialsBadge={<span>Last used</span>}
      />
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveTextContent("Continue with GitHub");
    expect(buttons[1]).toHaveTextContent("Create account");
    expect(screen.getByText("or")).toBeInTheDocument();
    expect(within(screen.getByText("Email").parentElement!).getByText("Last used"))
      .toBeInTheDocument();
  });
});

// Without the GITHUB_APP_* set the GitHub provider is not registered
// (src/lib/auth.ts), so the button would only lead to an error page.
describe("auth forms without the GitHub provider", () => {
  it("shows only the credentials form on login, even with a GitHub badge", () => {
    render(
      <LoginForm
        githubEnabled={false}
        githubBadge={<span>GitHub last used</span>}
        credentialsBadge={<span>Last used</span>}
      />
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent("Sign in");
    expect(screen.queryByText("Continue with GitHub")).not.toBeInTheDocument();
    expect(screen.queryByText("or")).not.toBeInTheDocument();
    expect(screen.queryByText("GitHub last used")).not.toBeInTheDocument();
    expect(within(screen.getByText("Email").parentElement!).getByText("Last used"))
      .toBeInTheDocument();
  });

  it("shows only the credentials form on register, even with a GitHub badge", () => {
    render(
      <RegisterForm
        githubEnabled={false}
        githubBadge={<span>GitHub last used</span>}
        credentialsBadge={<span>Last used</span>}
      />
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent("Create account");
    expect(screen.queryByText("Continue with GitHub")).not.toBeInTheDocument();
    expect(screen.queryByText("or")).not.toBeInTheDocument();
    expect(screen.queryByText("GitHub last used")).not.toBeInTheDocument();
    expect(within(screen.getByText("Email").parentElement!).getByText("Last used"))
      .toBeInTheDocument();
  });

  it("shows only the credentials form on the first-account form", () => {
    render(<RegisterForm mode="first-account" githubEnabled={false} />);

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent("Create account");
    expect(screen.queryByText("Continue with GitHub")).not.toBeInTheDocument();
    expect(screen.queryByText("or")).not.toBeInTheDocument();
  });
});

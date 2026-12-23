import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPush = vi.hoisted(() => vi.fn());

vi.mock("next-auth/react", () => ({
  signIn: vi.fn(),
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

describe("auth autocomplete", () => {
  it("sets email and current-password autocomplete on login", () => {
    render(<LoginForm githubEnabled />);

    expect(screen.getByLabelText("Email")).toHaveAttribute("autoComplete", "email");
    expect(screen.getByLabelText("Password")).toHaveAttribute(
      "autoComplete",
      "current-password"
    );
  });

  it("sets email and new-password autocomplete on registration", () => {
    render(<RegisterForm githubEnabled />);

    expect(screen.getByLabelText("Email")).toHaveAttribute("autoComplete", "email");
    expect(screen.getByLabelText("Password")).toHaveAttribute(
      "autoComplete",
      "new-password"
    );
    expect(screen.getByLabelText("Confirm Password")).toHaveAttribute(
      "autoComplete",
      "new-password"
    );
  });
});

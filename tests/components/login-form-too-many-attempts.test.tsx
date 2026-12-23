import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSignIn = vi.hoisted(() => vi.fn());

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import { LoginForm } from "@/app/auth/login/login-form";

function submit() {
  render(<LoginForm githubEnabled={false} />);
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "owner@example.com" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "a-password" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("login form errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("says that the account is limited and for how long", async () => {
    mockSignIn.mockResolvedValue({ error: "CredentialsSignin", code: "too_many_attempts" });
    submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many failed sign-ins for this email. Wait 15 minutes, then try again."
    );
  });

  it("keeps the generic message for a wrong password", async () => {
    mockSignIn.mockResolvedValue({ error: "CredentialsSignin", code: "credentials" });
    submit();

    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid email or password");
  });
});

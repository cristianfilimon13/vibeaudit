import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A11y M-01, L-01, L-06 on the auth pages: a form error is announced and tied
// to its fields (a toast alone is neither), each page has a main landmark and
// an h1, and the Name field has an autocomplete token.

const mockSignIn = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("sonner", () => ({ toast }));

// The error page reads the session for the GitHub identity mismatch.
vi.mock("@/lib/auth", () => ({ auth: vi.fn().mockResolvedValue(null) }));

import AuthLayout from "@/app/auth/layout";
import AuthErrorPage from "@/app/auth/error/page";
import { LoginForm } from "@/app/auth/login/login-form";
import { RegisterForm } from "@/app/auth/register/register-form";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// The inline error text on its 10% destructive tint: red-700 is 5.61:1 in light
// mode, the destructive token was 4.16:1. Dark mode keeps the token (5.46:1).
const ERROR_TEXT = ["text-red-700", "dark:text-destructive"];

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function fillRegister(confirmPassword: string) {
  fill("Name", "Ada");
  fill("Email", "ada@example.com");
  fill("Password", "a-long-password");
  fill("Confirm Password", confirmPassword);
  fireEvent.click(screen.getByRole("button", { name: "Create account" }));
}

describe("auth pages: landmarks and headings", () => {
  it("wraps the auth pages in a main landmark", () => {
    render(
      <AuthLayout>
        <p>page</p>
      </AuthLayout>
    );
    expect(screen.getByRole("main")).toHaveTextContent("page");
  });

  it("shows the decorative logo mark above the page", () => {
    render(
      <AuthLayout>
        <p>page</p>
      </AuthLayout>
    );
    const main = screen.getByRole("main");
    const mark = main.querySelector("svg");
    expect(mark).not.toBeNull();
    expect(mark).toHaveAttribute("aria-hidden", "true");
    const page = screen.getByText("page");
    expect(mark!.compareDocumentPosition(page) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryAllByRole("heading")).toHaveLength(0);
  });

  it("gives the sign-in form an h1", () => {
    render(<LoginForm githubEnabled={false} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("VibeAudit");
  });

  it("gives the registration form an h1", () => {
    render(<RegisterForm githubEnabled={false} />);
    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
  });

  it("gives the sign-in error page an h1", async () => {
    render(await AuthErrorPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "Sign-in could not finish"
    );
  });
});

// A11y H-06 (2026-12-01): CardTitle renders an h2, so the h1 must be the title
// itself, not a heading nested in it.
describe("auth pages: one title heading", () => {
  it("has no second heading around the h1", async () => {
    const error = render(await AuthErrorPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getAllByRole("heading")).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveAttribute("data-slot", "card-title");
    error.unmount();

    const login = render(<LoginForm githubEnabled={false} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveAttribute("data-slot", "card-title");
    login.unmount();

    render(<RegisterForm githubEnabled={false} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveAttribute("data-slot", "card-title");
  });
});

describe("register form: autocomplete", () => {
  it("sets the name autocomplete token on the Name field", () => {
    render(<RegisterForm githubEnabled={false} />);
    expect(screen.getByLabelText("Name")).toHaveAttribute("autoComplete", "name");
  });
});

describe("auth forms: inline errors", () => {
  it("login: announces a failed sign-in inline and marks both fields invalid", async () => {
    mockSignIn.mockResolvedValue({ error: "CredentialsSignin", ok: false });
    render(<LoginForm githubEnabled={false} />);
    fill("Email", "ada@example.com");
    fill("Password", "wrong");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Invalid email or password");
    expect(alert).toHaveClass(...ERROR_TEXT);
    for (const label of ["Email", "Password"]) {
      expect(screen.getByLabelText(label)).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByLabelText(label)).toHaveAccessibleDescription(
        "Invalid email or password"
      );
    }
    // The toast stays as a second signal.
    expect(toast.error).toHaveBeenCalledWith("Invalid email or password");
  });

  it("login: a clean form has no error and no invalid field", () => {
    render(<LoginForm githubEnabled={false} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Email")).not.toHaveAttribute("aria-invalid");
  });

  it("register: ties a password mismatch to the Confirm Password field", async () => {
    render(<RegisterForm githubEnabled={false} />);
    fillRegister("another-password");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Passwords do not match");
    expect(alert).toHaveClass(...ERROR_TEXT);
    const confirm = screen.getByLabelText("Confirm Password");
    expect(confirm).toHaveAttribute("aria-invalid", "true");
    expect(confirm).toHaveAccessibleDescription("Passwords do not match");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("register: announces a server error inline", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "Email already registered" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      })
    );
    render(<RegisterForm githubEnabled={false} />);
    fillRegister("a-long-password");

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Email already registered")
    );
    expect(toast.error).toHaveBeenCalledWith("Email already registered");
  });
});

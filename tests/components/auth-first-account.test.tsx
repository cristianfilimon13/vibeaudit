/**
 * The auth pages follow the first-account rule:
 * /auth/login shows the first-account form on an empty instance, the register
 * link and /auth/register follow isSignupOpen(), and a 403 SIGNUP_CLOSED is
 * explained instead of shown as a raw code. A successful registration signs the
 * new account in and opens the dashboard; if that sign-in fails, the form falls
 * back to the sign-in page.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockUserCount = vi.hoisted(() => vi.fn());
const mockPush = vi.hoisted(() => vi.fn());
const mockRefresh = vi.hoisted(() => vi.fn());
const mockRedirect = vi.hoisted(() =>
  vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  })
);
const mockToast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const mockSignIn = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: { user: { count: () => mockUserCount() } },
}));

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The real badge is an async server component that reads cookies().
vi.mock("@/components/auth/last-used-badge", () => ({
  LastUsedBadge: () => null,
}));

vi.mock("next-auth/react", () => ({ signIn: mockSignIn }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
  useSearchParams: () => ({ get: () => null }),
  redirect: (url: string) => mockRedirect(url),
}));

vi.mock("sonner", () => ({ toast: mockToast }));

import LoginPage from "@/app/auth/login/page";
import RegisterPage from "@/app/auth/register/page";
import { RegisterForm } from "@/app/auth/register/register-form";

const originalAllowSignup = process.env.ALLOW_SIGNUP;
const fetchMock = vi.fn();

function fillAndSubmit() {
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Admin" } });
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "admin@example.com" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "long-enough" },
  });
  fireEvent.change(screen.getByLabelText("Confirm Password"), {
    target: { value: "long-enough" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create account" }));
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.ALLOW_SIGNUP;
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalAllowSignup === undefined) {
    delete process.env.ALLOW_SIGNUP;
  } else {
    process.env.ALLOW_SIGNUP = originalAllowSignup;
  }
});

describe("/auth/login", () => {
  it("shows the first-account form on an empty instance", async () => {
    mockUserCount.mockResolvedValue(0);

    render(await LoginPage());

    expect(screen.getByText("Create the first account")).toBeInTheDocument();
    expect(
      screen.getByText("This account becomes the instance admin.")
    ).toBeInTheDocument();
    expect(screen.queryByText("Sign in to your account")).not.toBeInTheDocument();
    // This form is the sign-in page itself, so no "Sign in" link back to it.
    expect(screen.queryByText(/Already have an account/)).not.toBeInTheDocument();
  });

  it("shows the login form without a register link once an account exists", async () => {
    mockUserCount.mockResolvedValue(1);

    render(await LoginPage());

    expect(screen.getByText("Sign in to your account")).toBeInTheDocument();
    expect(screen.queryByText("Create the first account")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Register" })).not.toBeInTheDocument();
  });

  it("shows the register link when ALLOW_SIGNUP=true", async () => {
    process.env.ALLOW_SIGNUP = "true";
    mockUserCount.mockResolvedValue(1);

    render(await LoginPage());

    expect(screen.getByRole("link", { name: "Register" })).toHaveAttribute(
      "href",
      "/auth/register"
    );
  });
});

describe("/auth/register", () => {
  it("redirects to /auth/login when registration is closed", async () => {
    mockUserCount.mockResolvedValue(1);

    await expect(RegisterPage()).rejects.toThrow("NEXT_REDIRECT:/auth/login");
    expect(mockRedirect).toHaveBeenCalledWith("/auth/login");
  });

  // The first account is created on /auth/login, which explains that it
  // becomes the admin.
  it("redirects to /auth/login on an empty instance", async () => {
    mockUserCount.mockResolvedValue(0);

    await expect(RegisterPage()).rejects.toThrow("NEXT_REDIRECT:/auth/login");
  });

  it("redirects to /auth/login on an empty instance when ALLOW_SIGNUP=true", async () => {
    process.env.ALLOW_SIGNUP = "true";
    mockUserCount.mockResolvedValue(0);

    await expect(RegisterPage()).rejects.toThrow("NEXT_REDIRECT:/auth/login");
  });

  it("renders the register form when ALLOW_SIGNUP=true", async () => {
    process.env.ALLOW_SIGNUP = "true";
    mockUserCount.mockResolvedValue(1);

    render(await RegisterPage());

    expect(screen.getByText("Create Account")).toBeInTheDocument();
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});

describe("RegisterForm", () => {
  it("explains a 403 SIGNUP_CLOSED instead of showing the raw code", async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { error: "SIGNUP_CLOSED" }));
    render(<RegisterForm githubEnabled />);

    fillAndSubmit();

    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent(
      "Registration is closed on this instance. Ask the admin for an account."
    );
    // red-700 on the destructive tint is 5.61:1; the destructive token was
    // 4.16:1 in light mode. Dark mode keeps the token (5.46:1).
    expect(notice).toHaveClass("text-red-700", "dark:text-destructive");
    expect(screen.queryByText("SIGNUP_CLOSED")).not.toBeInTheDocument();
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockSignIn).not.toHaveBeenCalled();
  });

  // The browser address is not the one AUTH_URL names, so the proxy refused
  // the request: say which address to use instead of showing the raw code.
  it.each(["register", "first-account"] as const)(
    "explains a 403 ORIGIN_MISMATCH on the %s form",
    async (mode) => {
      fetchMock.mockResolvedValue(jsonResponse(403, { error: "ORIGIN_MISMATCH" }));
      render(<RegisterForm mode={mode} githubEnabled />);

      fillAndSubmit();

      const notice = await screen.findByRole("alert");
      expect(notice).toHaveTextContent(
        "This address is not the one this instance is set up for (AUTH_URL)."
      );
      expect(notice).toHaveTextContent(
        "Open VibeAudit at that address, or ask the admin to set AUTH_URL to this one."
      );
      expect(notice).toHaveClass("text-red-700", "dark:text-destructive");
      expect(screen.queryByText(/ORIGIN_MISMATCH/)).not.toBeInTheDocument();
      expect(screen.queryByText(/registration is closed/i)).not.toBeInTheDocument();
      // Nothing says an account exists: the request never reached the server.
      expect(screen.queryByText(/an account already exists/i)).not.toBeInTheDocument();
      expect(mockToast.error).not.toHaveBeenCalled();
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockSignIn).not.toHaveBeenCalled();
    }
  );

  it("keeps the toast for other registration errors", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { error: "Email already registered" })
    );
    render(<RegisterForm githubEnabled />);

    fillAndSubmit();

    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith("Email already registered")
    );
    // The error is also inline, and it is the server's error, not
    // the signup-closed explanation.
    expect(screen.getByRole("alert")).toHaveTextContent("Email already registered");
    expect(screen.queryByText(/registration is closed/i)).not.toBeInTheDocument();
    expect(mockSignIn).not.toHaveBeenCalled();
  });

  it("does not register or sign in when the passwords do not match", () => {
    render(<RegisterForm githubEnabled />);

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Admin" } });
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "admin@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "long-enough" },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: "different-one" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));

    expect(mockToast.error).toHaveBeenCalledWith("Passwords do not match");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockSignIn).not.toHaveBeenCalled();
  });

  // bcrypt reads only the first 72 bytes, so the form refuses a longer password
  // before it sends anything. "é" is two bytes: 37 characters, 73 bytes.
  it("shows the password rule and sends nothing for a 73-byte password on the first-account form", () => {
    const password = `${"é".repeat(36)}x`;
    render(<RegisterForm mode="first-account" githubEnabled />);

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Admin" } });
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "admin@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: password },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: password },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));

    const notice = screen.getByRole("alert");
    expect(notice).toHaveTextContent(
      "Password must be at most 72 bytes (72 plain ASCII characters, fewer with accents or emoji)."
    );
    expect(notice).toHaveClass("text-red-700", "dark:text-destructive");
    const passwordInput = screen.getByLabelText("Password");
    expect(passwordInput).toHaveAttribute("aria-invalid", "true");
    expect(passwordInput).toHaveAttribute("aria-describedby", notice.id);
    expect(screen.getByLabelText("Confirm Password")).not.toHaveAttribute("aria-invalid");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockSignIn).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Create account" })).toBeEnabled();
  });

  it("signs the first account in and opens the dashboard", async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, { message: "Account created" }));
    mockSignIn.mockResolvedValue({ ok: true, error: undefined });
    render(<RegisterForm mode="first-account" githubEnabled />);

    fillAndSubmit();

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/register",
      expect.objectContaining({ method: "POST" })
    );
    expect(mockSignIn).toHaveBeenCalledWith("credentials", {
      email: "admin@example.com",
      password: "long-enough",
      redirect: false,
    });
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("re-renders /auth/login when the first account's sign-in fails", async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, { message: "Account created" }));
    mockSignIn.mockResolvedValue({ ok: false, error: "CredentialsSignin" });
    render(<RegisterForm mode="first-account" githubEnabled />);

    fillAndSubmit();

    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1));
    expect(mockToast.success).toHaveBeenCalledWith("Account created. Please sign in.");
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("falls back to sign-in, not an error, when the sign-in call throws", async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, { message: "Account created" }));
    mockSignIn.mockRejectedValue(new Error("network down"));
    render(<RegisterForm mode="first-account" githubEnabled />);

    fillAndSubmit();

    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1));
    expect(mockToast.success).toHaveBeenCalledWith("Account created. Please sign in.");
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  // A stale first-account form: someone created the first account meanwhile.
  it("offers sign-in after a 403 SIGNUP_CLOSED on the first-account form", async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { error: "SIGNUP_CLOSED" }));
    render(<RegisterForm mode="first-account" githubEnabled />);

    fillAndSubmit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Registration is closed on this instance."
    );
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it("offers sign-in after an email refusal on the first-account form", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { error: "Email already registered" })
    );
    render(<RegisterForm mode="first-account" githubEnabled />);

    fillAndSubmit();

    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith("Email already registered")
    );
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it("signs a regular registration in and opens the dashboard", async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, { message: "Account created" }));
    mockSignIn.mockResolvedValue({ ok: true, error: undefined });
    render(<RegisterForm githubEnabled />);

    fillAndSubmit();

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard"));
    expect(mockSignIn).toHaveBeenCalledWith("credentials", {
      email: "admin@example.com",
      password: "long-enough",
      redirect: false,
    });
    expect(mockPush).not.toHaveBeenCalledWith("/auth/login");
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("sends a regular registration to /auth/login when its sign-in fails", async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, { message: "Account created" }));
    mockSignIn.mockResolvedValue({ ok: false, error: "CredentialsSignin" });
    render(<RegisterForm githubEnabled />);

    fillAndSubmit();

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/auth/login"));
    expect(mockToast.success).toHaveBeenCalledWith("Account created. Please sign in.");
    expect(mockPush).not.toHaveBeenCalledWith("/dashboard");
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});

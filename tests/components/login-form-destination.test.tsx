import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSignIn = vi.hoisted(() => vi.fn());
const search = vi.hoisted(() => ({ value: "" }));

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search.value),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import { LoginForm } from "@/app/auth/login/login-form";

// The server never sees the fragment: the proxy and the (dashboard) layout
// redirect to the login page without it, and the browser keeps it there. The
// form reads it when the user signs in, not when the page renders. The
// password path is a full page load: Settings picks its tab from the hash on
// load, and a client navigation renders it before the hash is in the URL.
// jsdom's `location.assign` is non-configurable, so it cannot be spied on.
// The test swaps in a location with the three members the form reads.
const assign = vi.fn();
const location = { hash: "", origin: "http://localhost:3135", assign };

async function signInWithPassword() {
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "user@example.com" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "a-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSignIn.mockResolvedValue({ error: undefined, ok: true });
  search.value = "";
  location.hash = "";
  vi.stubGlobal("location", location);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("login form destination", () => {
  describe("without a callbackUrl and with #integrations (invalid session cookie)", () => {
    beforeEach(() => {
      search.value = "";
    });

    it("sends the password sign-in to the Integrations tab", async () => {
      render(<LoginForm githubEnabled />);
      window.location.hash = "#integrations";

      await signInWithPassword();

      expect(mockSignIn).toHaveBeenCalledWith(
        "credentials",
        expect.objectContaining({ redirect: false })
      );
      expect(assign).toHaveBeenCalledWith("/settings#integrations");
    });

    it("sends the GitHub sign-in to the Integrations tab", () => {
      render(<LoginForm githubEnabled />);
      window.location.hash = "#integrations";

      fireEvent.click(screen.getByRole("button", { name: "Continue with GitHub" }));

      expect(mockSignIn).toHaveBeenCalledWith("github", {
        callbackUrl: "/settings#integrations",
      });
    });
  });

  describe("with callbackUrl=/settings and #integrations (no session cookie)", () => {
    beforeEach(() => {
      search.value = "?callbackUrl=%2Fsettings";
    });

    it("sends the password sign-in to the Integrations tab", async () => {
      render(<LoginForm githubEnabled />);
      window.location.hash = "#integrations";

      await signInWithPassword();

      expect(assign).toHaveBeenCalledWith("/settings#integrations");
    });

    it("sends the GitHub sign-in to the Integrations tab", () => {
      render(<LoginForm githubEnabled />);
      window.location.hash = "#integrations";

      fireEvent.click(screen.getByRole("button", { name: "Continue with GitHub" }));

      expect(mockSignIn).toHaveBeenCalledWith("github", {
        callbackUrl: "/settings#integrations",
      });
    });
  });

  describe("without a callbackUrl and without a hash", () => {
    it("sends the password sign-in to the dashboard", async () => {
      render(<LoginForm githubEnabled />);

      await signInWithPassword();

      expect(assign).toHaveBeenCalledWith("/dashboard");
    });

    it("sends the GitHub sign-in to the dashboard", () => {
      render(<LoginForm githubEnabled />);

      fireEvent.click(screen.getByRole("button", { name: "Continue with GitHub" }));

      expect(mockSignIn).toHaveBeenCalledWith("github", { callbackUrl: "/dashboard" });
    });
  });

  describe("with a callbackUrl on another origin", () => {
    beforeEach(() => {
      search.value = `?callbackUrl=${encodeURIComponent("https://evil.example/phish")}`;
    });

    it("sends the password sign-in to the dashboard, not to the other origin", async () => {
      render(<LoginForm githubEnabled />);

      await signInWithPassword();

      expect(assign).toHaveBeenCalledWith("/dashboard");
    });
  });

  it("keeps a failed password sign-in on the login page", async () => {
    mockSignIn.mockResolvedValueOnce({ error: "CredentialsSignin" });
    render(<LoginForm githubEnabled />);
    window.location.hash = "#integrations";

    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "wrong" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(mockSignIn).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sign in" })).not.toBeDisabled()
    );
    expect(assign).not.toHaveBeenCalled();
  });
});

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// /auth/error?reason=github_identity_mismatch is reached by a signed-in user
// whose GitHub sign-in came back as another GitHub identity: in practice the
// browser is signed in to a different account on github.com. The page names
// that cause and the fix first, the deliberate identity change second, and
// sends a signed-in user back to Settings, not to the sign-in form.

const mockAuth = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth", () => ({ auth: mockAuth }));

import AuthErrorPage from "@/app/auth/error/page";

async function renderPage(reason?: string) {
  render(await AuthErrorPage({ searchParams: Promise.resolve({ reason }) }));
}

const SIGNED_IN = { user: { id: "user-1" } };

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue(null);
});

describe("AuthErrorPage — github_identity_mismatch", () => {
  it("names the other GitHub account as the cause and the fix before the disconnect path", async () => {
    mockAuth.mockResolvedValue(SIGNED_IN);

    await renderPage("github_identity_mismatch");

    const cause = screen.getByText(
      "Your VibeAudit account is connected to another GitHub account. GitHub signs you in as the account this browser uses on github.com. Sign out of GitHub, or switch to the account you connected, then reconnect GitHub."
    );
    const disconnect = screen.getByText(
      "To use this GitHub account instead, disconnect the current one in Settings → Connected accounts, then connect this one. You can disconnect it only while another sign-in method, like a password, works. GitHub App projects the new account can't see stop auditing."
    );
    expect(
      cause.compareDocumentPosition(disconnect) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("sends a signed-in user back to Settings, not to the sign-in form", async () => {
    mockAuth.mockResolvedValue(SIGNED_IN);

    await renderPage("github_identity_mismatch");

    expect(screen.getByRole("link", { name: "Back to Settings" })).toHaveAttribute(
      "href",
      "/settings"
    );
    expect(screen.queryByRole("link", { name: "Return to sign in" })).not.toBeInTheDocument();
  });

  it("offers the sign-in form when the session is gone", async () => {
    await renderPage("github_identity_mismatch");

    expect(screen.getByRole("link", { name: "Return to sign in" })).toHaveAttribute(
      "href",
      "/auth/login"
    );
    expect(screen.queryByRole("link", { name: "Back to Settings" })).not.toBeInTheDocument();
  });
});

describe("AuthErrorPage — session_revoked", () => {
  it("says the session closed before GitHub was connected, and how to connect it again", async () => {
    await renderPage("session_revoked");

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "Your session ended before GitHub was connected"
    );
    expect(
      screen.getByText(
        "This browser's session was closed, for example by a password change, so GitHub was not connected to your account. Sign in again, then connect GitHub in Settings → Connected accounts."
      )
    ).toBeInTheDocument();
  });

  it("offers the sign-in form without reading a session", async () => {
    mockAuth.mockResolvedValue(SIGNED_IN);

    await renderPage("session_revoked");

    expect(screen.getByRole("link", { name: "Return to sign in" })).toHaveAttribute(
      "href",
      "/auth/login"
    );
    expect(screen.queryByRole("link", { name: "Back to Settings" })).not.toBeInTheDocument();
    expect(mockAuth).not.toHaveBeenCalled();
  });
});

describe("AuthErrorPage — the other reasons keep their behavior", () => {
  it.each([
    { reason: "no_email", title: "GitHub did not share an email address" },
    { reason: "signup_closed", title: "Registration is closed on this instance" },
    { reason: undefined, title: "Sign-in could not finish" },
    { reason: "anything_else", title: "Sign-in could not finish" },
  ])("shows '$title' and the sign-in link for $reason", async ({ reason, title }) => {
    mockAuth.mockResolvedValue(SIGNED_IN);

    await renderPage(reason);

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(title);
    expect(screen.getByRole("link", { name: "Return to sign in" })).toHaveAttribute(
      "href",
      "/auth/login"
    );
    expect(screen.queryByRole("link", { name: "Back to Settings" })).not.toBeInTheDocument();
    expect(mockAuth).not.toHaveBeenCalled();
  });
});

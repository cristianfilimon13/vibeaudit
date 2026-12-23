import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The repository list is read with the user's own GitHub token. When that
// token cannot be used, the route refuses with a code instead of serving an
// older list; the picker says what happened and how to fix it.

const mockSignIn = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

import { InstallationPicker } from "@/components/redesign/projects/new/installation-picker";
import { InstallationRepoPicker } from "@/components/redesign/projects/new/installation-repo-picker";

const installation = {
  id: "inst-row-1",
  installationId: "123",
  accountLogin: "acme",
  accountType: "Organization",
  repositories: [],
  repositoriesSyncedAt: null,
};

function replyWith(status: number, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }))
  );
}

function renderRepoPicker() {
  return render(<InstallationRepoPicker installation={installation} onPick={() => {}} />);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("InstallationRepoPicker refusals", () => {
  it("asks to reconnect GitHub on a 409 github_reauth_required", async () => {
    replyWith(409, { error: "github_reauth_required" });

    renderRepoPicker();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your GitHub sign-in expired. Reconnect GitHub to load this installation's repositories."
    );
    const button = screen.getByRole("button", { name: "Reconnect GitHub" });
    expect(screen.getByRole("alert")).not.toContainElement(button);

    fireEvent.click(button);

    expect(mockSignIn).toHaveBeenCalledWith("github", {
      callbackUrl: window.location.href,
    });
  });

  it("asks to connect GitHub on a 409 github_not_linked", async () => {
    replyWith(409, { error: "github_not_linked" });

    renderRepoPicker();

    // No project exists yet in the wizard: the sentence is about the list.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Connect your GitHub account to see this installation's repositories. The list shows only the repositories you can read on GitHub."
    );
    expect(screen.getByRole("button", { name: "Connect GitHub" })).toBeInTheDocument();
  });

  it("says GitHub could not be reached on a 503, without a sign-in", async () => {
    replyWith(503, { error: "github_unavailable" });

    renderRepoPicker();

    // Opening a list starts nothing, so the sentence does not say it.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't reach GitHub to load the repositories. Try again in a moment."
    );
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
  });

  // GitHub answers 403/404 on the list: the user left the organization, or its
  // SAML single sign-on session is missing. A sign-in does not fix it.
  it("says the account can no longer list the repositories on a 409 github_access_lost", async () => {
    replyWith(409, { error: "github_access_lost" });

    renderRepoPicker();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your GitHub account can no longer list this installation's repositories. On GitHub, check that you still belong to its organization and, if the organization uses SAML single sign-on, that your session is active. Then try again."
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("keeps the server's message for any other refusal", async () => {
    replyWith(403, { error: "Forbidden" });

    renderRepoPicker();

    expect(await screen.findByRole("alert")).toHaveTextContent("Forbidden");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("keeps the fallback when the refusal has no message", async () => {
    replyWith(500, {});

    renderRepoPicker();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load repositories"
    );
  });
});

// After the upgrade every cached repo list is cleared, so the stored count
// reads 0 until the list is read again. The picker does not show that 0.
describe("InstallationPicker repo count", () => {
  it("says the list loads on open instead of 0 repos when it was never read", async () => {
    replyWith(200, { installations: [installation] });

    render(<InstallationPicker installUrl={null} onPick={() => {}} />);

    expect(await screen.findByText("@acme")).toBeInTheDocument();
    expect(screen.queryByText(/0 repos/)).not.toBeInTheDocument();
    expect(
      screen.getByText("Organization - repo list loads when you open it")
    ).toBeInTheDocument();
  });

  it("shows the count of a list that was read", async () => {
    replyWith(200, {
      installations: [
        {
          ...installation,
          repositories: [{ id: "1" }, { id: "2" }],
          repositoriesSyncedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    });

    render(<InstallationPicker installUrl={null} onPick={() => {}} />);

    await waitFor(() =>
      expect(screen.getByText("Organization - 2 repos")).toBeInTheDocument()
    );
  });
});

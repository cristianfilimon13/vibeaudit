import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Changing the source to a GitHub App repository checks the user's GitHub
// access live. A refusal is a code; the dialog turns it into a sentence and,
// when a GitHub sign-in fixes it, a Connect / Reconnect button.

const mockSignIn = vi.hoisted(() => vi.fn());

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/components/redesign/projects/new/installation-picker", () => ({
  InstallationPicker: ({ onPick }: { onPick: (installation: unknown) => void }) => (
    <button
      type="button"
      onClick={() =>
        onPick({
          id: "inst-1",
          installationId: "123",
          accountLogin: "acme",
          accountType: "Organization",
          repositories: [],
        })
      }
    >
      Pick installation
    </button>
  ),
}));

vi.mock("@/components/redesign/projects/new/installation-repo-picker", () => ({
  InstallationRepoPicker: ({ onPick }: { onPick: (repo: unknown) => void }) => (
    <button
      type="button"
      onClick={() =>
        onPick({
          name: "app",
          nameWithOwner: "acme/app",
          repoPath: "https://github.com/acme/app",
          defaultBranch: "main",
          branchOptions: ["main"],
          language: null,
          sizeKb: 0,
          updatedAt: null,
          stars: 0,
          repoType: "github_app",
          installationId: "inst-1",
          githubRepoId: "1001",
        })
      }
    >
      Pick app repo
    </button>
  ),
}));

import { ChangeSourceModal } from "@/components/redesign/projects/settings/change-source-modal";

const project = {
  id: "project-1",
  repoType: "github_app",
  repoPath: "https://github.com/acme/app",
  installationId: "inst-1",
  githubRepoId: "1001",
};

function refuseWith(body: unknown) {
  global.fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => body });
}

async function confirmGithubAppSource() {
  render(<ChangeSourceModal project={project} githubAppSlug="example-app" />);
  fireEvent.click(screen.getByRole("button", { name: /Change source/i }));
  fireEvent.click(await screen.findByRole("button", { name: "Pick installation" }));
  fireEvent.click(screen.getByRole("button", { name: "Pick app repo" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm source" }));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ChangeSourceModal · GitHub access refusal", () => {
  it("says the sign-in expired and offers Reconnect GitHub on a 409 github_reauth_required", async () => {
    refuseWith({ error: "github_reauth_required" });

    await confirmGithubAppSource();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your GitHub sign-in expired. Reconnect GitHub, then try again.");
    expect(alert).not.toHaveTextContent("github_reauth_required");

    const button = screen.getByRole("button", { name: "Reconnect GitHub" });
    expect(alert).not.toContainElement(button);
    fireEvent.click(button);
    expect(mockSignIn).toHaveBeenCalledWith("github", { callbackUrl: window.location.href });
  });

  it("asks to connect GitHub on a 409 github_not_linked", async () => {
    refuseWith({ error: "github_not_linked" });

    await confirmGithubAppSource();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/^Connect your GitHub account/);
    expect(alert).not.toHaveTextContent("github_not_linked");
    expect(screen.getByRole("button", { name: "Connect GitHub" })).toBeInTheDocument();
  });

  it("says nothing was saved on a 503 github_unavailable, without a sign-in", async () => {
    refuseWith({ error: "github_unavailable" });

    await confirmGithubAppSource();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't reach GitHub to check your access to this repository, so nothing was saved. Try again in a moment."
    );
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
  });

  it("explains a 400 repo_not_in_installation and says what to do, without a sign-in", async () => {
    refuseWith({ error: "repo_not_in_installation" });

    await confirmGithubAppSource();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "GitHub didn't confirm this repository for you: your GitHub account or the GitHub App can't read it, or the path points to another repository. Pick it again from the list. If it isn't there, check its access on GitHub."
    );
    expect(alert).not.toHaveTextContent("repo_not_in_installation");
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
  });

  it("keeps the server's message for any other refusal", async () => {
    refuseWith({ error: "installationId is required" });

    await confirmGithubAppSource();

    expect(await screen.findByRole("alert")).toHaveTextContent("installationId is required");
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
  });

  it("drops the sign-in button when the user picks another source", async () => {
    refuseWith({ error: "github_reauth_required" });
    await confirmGithubAppSource();
    await screen.findByRole("button", { name: "Reconnect GitHub" });

    fireEvent.click(screen.getByRole("button", { name: "Filesystem" }));

    expect(screen.queryByRole("button", { name: "Reconnect GitHub" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

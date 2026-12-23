import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Creating a GitHub App project checks the user's GitHub access live. The
// repository list can come from the cache without the user's token, so the
// create is often the first call that uses that token. A refusal is a code;
// the wizard turns it into a sentence and, when a GitHub sign-in fixes it, a
// Connect / Reconnect action.

const mockSignIn = vi.hoisted(() => vi.fn());

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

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

import { NewProjectClient } from "@/app/(dashboard)/projects/new/new-project-client";

type ToastOptions = { action?: { label: string; onClick: () => void } } | undefined;

function response(body: unknown, ok = true) {
  return { ok, json: async () => body };
}

function refuseCreateWith(body: unknown) {
  global.fetch = vi.fn((input: string | URL) => {
    const url = String(input);
    if (url === "/api/projects") return Promise.resolve(response(body, false));
    if (url.startsWith("/api/audit/estimate-default")) {
      return Promise.resolve(
        response({ usdEstimate: 1, usdLow: 0.5, usdHigh: 1.5, defaultCapUsd: 10 })
      );
    }
    return Promise.resolve(response({}, false));
  }) as typeof fetch;
}

function sourceButton(source: string): HTMLElement {
  const button = document.querySelector<HTMLElement>(`button[data-source="${source}"]`);
  if (!button) throw new Error(`No source button with data-source="${source}"`);
  return button;
}

async function createGithubAppProject() {
  render(
    <NewProjectClient
      filesystem={{ enabled: false, reason: "disabled" }}
      hasGithubApp
      githubAppSlug="example-app"
      canCreateGithubApp={false}
      engineChoice={null}
      autoStartEnabled
    />
  );
  fireEvent.click(sourceButton("github_app"));
  fireEvent.click(screen.getByRole("button", { name: "Pick installation" }));
  fireEvent.click(screen.getByRole("button", { name: "Pick app repo" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Save$/ }));
}

function lastToast() {
  return vi.mocked(toast.error).mock.calls.at(-1) as unknown as [string, ToastOptions];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("NewProjectClient · GitHub access refusal on create", () => {
  it("says the sign-in expired and offers Reconnect GitHub on a 409 github_reauth_required", async () => {
    refuseCreateWith({ error: "github_reauth_required" });

    await createGithubAppProject();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your GitHub sign-in expired. Reconnect GitHub, then try again.");
    expect(alert).not.toHaveTextContent("github_reauth_required");

    // The action sits next to the message, not inside the announced alert.
    const button = screen.getByRole("button", { name: "Reconnect GitHub" });
    expect(alert).not.toContainElement(button);
    fireEvent.click(button);
    expect(mockSignIn).toHaveBeenCalledWith("github", { callbackUrl: window.location.href });

    // The toast carries the same sentence and the same sign-in.
    const [message, options] = lastToast();
    expect(message).toBe("Your GitHub sign-in expired. Reconnect GitHub, then try again.");
    expect(options?.action?.label).toBe("Reconnect GitHub");
    mockSignIn.mockClear();
    options?.action?.onClick();
    expect(mockSignIn).toHaveBeenCalledWith("github", { callbackUrl: window.location.href });
  });

  it("asks to connect GitHub on a 409 github_not_linked", async () => {
    refuseCreateWith({ error: "github_not_linked" });

    await createGithubAppProject();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/^Connect your GitHub account/);
    expect(alert).not.toHaveTextContent("github_not_linked");
    expect(screen.getByRole("button", { name: "Connect GitHub" })).toBeInTheDocument();
    expect(lastToast()[1]?.action?.label).toBe("Connect GitHub");
  });

  it("says nothing was saved on a 503 github_unavailable, without a sign-in", async () => {
    refuseCreateWith({ error: "github_unavailable" });

    await createGithubAppProject();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Couldn't reach GitHub to check your access to this repository, so nothing was saved. Try again in a moment."
    );
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
    expect(toast.error).toHaveBeenLastCalledWith(
      "Couldn't reach GitHub to check your access to this repository, so nothing was saved. Try again in a moment."
    );
  });

  it("says the installation is another user's on a 409 installation_not_owned", async () => {
    refuseCreateWith({ error: "installation_not_owned" });

    await createGithubAppProject();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/another user/);
    expect(alert).not.toHaveTextContent("installation_not_owned");
  });

  it("explains a 400 repo_not_in_installation and says what to do, without a sign-in", async () => {
    refuseCreateWith({ error: "repo_not_in_installation" });

    await createGithubAppProject();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "GitHub didn't confirm this repository for you: your GitHub account or the GitHub App can't read it, or the path points to another repository. Pick it again from the list. If it isn't there, check its access on GitHub."
    );
    expect(alert).not.toHaveTextContent("repo_not_in_installation");
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
  });

  it("drops the sign-in action when the user retries", async () => {
    refuseCreateWith({ error: "github_reauth_required" });
    await createGithubAppProject();
    await screen.findByRole("button", { name: "Reconnect GitHub" });

    refuseCreateWith({ error: "Repository is private" });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Repository is private");
    });
    expect(screen.queryByRole("button", { name: "Reconnect GitHub" })).not.toBeInTheDocument();
    expect(toast.error).toHaveBeenLastCalledWith("Repository is private");
  });
});

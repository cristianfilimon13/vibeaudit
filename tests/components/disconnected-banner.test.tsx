import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSignIn = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: mockToastError },
}));

vi.mock("@/components/redesign/projects/new/installation-picker", () => ({
  InstallationPicker: () => <div>Installation picker</div>,
}));

vi.mock("@/components/redesign/projects/new/installation-repo-picker", () => ({
  InstallationRepoPicker: () => <div>Repository picker</div>,
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "project-1",
    projectSlug: "project-1",
    resolveRunId: (s: string) => s,
    resolveRunSlug: (id: string) => id,
  }),
}));

import {
  DisconnectedBanner,
  GithubAppOffBanner,
  GithubNotLinkedBanner,
  toastGithubAccessRefusal,
} from "@/components/redesign/projects/disconnected-banner";
import { githubAccessErrorMessage } from "@/lib/github/access-error-copy";

const APP_ON = { githubAppEnabled: true };
const APP_OFF = { githubAppEnabled: false };

const project = {
  id: "project-1",
  repoType: "github_app",
  repoPath: "https://github.com/acme/app",
  installationId: "inst-1",
  githubRepoId: "1001",
};

describe("DisconnectedBanner", () => {
  beforeEach(() => {
    mockSignIn.mockReset();
  });

  it("renders reconnect actions and URL-encodes state back to the project", () => {
    render(
      <DisconnectedBanner
        project={{ ...project, disconnectReason: "INSTALLATION_REMOVED" }}
        githubAppSlug="example-app"
      />
    );

    expect(screen.getByText("GitHub App was removed.")).toBeInTheDocument();
    expect(
      screen.getByText("Reinstall it or change source before the next audit run.")
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Reinstall/i })).toHaveAttribute(
      "href",
      "https://github.com/apps/example-app/installations/new?state=%2Fprojects%2Fproject-1"
    );
    expect(screen.getByRole("button", { name: /Change source/i })).toBeInTheDocument();
  });

  // A disconnect written before the reason column has no reason. It came from
  // a removed installation, so it reads as one.
  it("treats a missing reason as a removed installation", () => {
    render(<DisconnectedBanner project={project} githubAppSlug="example-app" />);

    expect(screen.getByText("GitHub App was removed.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Reinstall/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Change source/i })).toBeInTheDocument();
  });

  it("says the App lost access to the repository and offers only Change source", () => {
    render(
      <DisconnectedBanner
        project={{ ...project, disconnectReason: "REPO_REMOVED" }}
        githubAppSlug="example-app"
      />
    );

    expect(
      screen.getByText("The GitHub App can no longer read this repository.")
    ).toBeInTheDocument();
    expect(screen.queryByText("GitHub App was removed.")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Reinstall/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Change source/i })).toBeInTheDocument();
  });

  it("says the project used another user's installation and offers no Reinstall", () => {
    render(
      <DisconnectedBanner
        project={{ ...project, disconnectReason: "INSTALLATION_NOT_OWNED" }}
        githubAppSlug="example-app"
      />
    );

    expect(
      screen.getByText("This project used another user's GitHub App installation.")
    ).toBeInTheDocument();
    expect(screen.queryByText("GitHub App was removed.")).not.toBeInTheDocument();
    // Reinstalling would not fix it: the installation stays the other user's.
    expect(screen.queryByRole("link", { name: /Reinstall/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Change source/i })).toBeInTheDocument();
  });
});

describe("GithubNotLinkedBanner", () => {
  beforeEach(() => {
    mockSignIn.mockReset();
  });

  it("asks the user to connect a GitHub account and offers no source actions", () => {
    render(<GithubNotLinkedBanner />);

    expect(
      screen.getByText("Connect your GitHub account to audit this project.")
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Reinstall/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Change source/i })).not.toBeInTheDocument();
  });

  it("signs in with GitHub on Connect GitHub", () => {
    render(<GithubNotLinkedBanner />);

    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));

    expect(mockSignIn).toHaveBeenCalledTimes(1);
    expect(mockSignIn).toHaveBeenCalledWith(
      "github",
      expect.objectContaining({ callbackUrl: window.location.href })
    );
  });
});

describe("toastGithubAccessRefusal", () => {
  beforeEach(() => {
    mockSignIn.mockReset();
    mockToastError.mockReset();
  });

  type ToastAction = { label: string; onClick: () => void };
  const lastToast = () =>
    mockToastError.mock.calls.at(-1) as [string, { action?: ToastAction } | undefined];

  it("shows the access-check message with Connect GitHub for github_not_linked", () => {
    toastGithubAccessRefusal({ error: "github_not_linked" }, "Could not start audit run", APP_ON);

    const [message, options] = lastToast();
    expect(message).toBe(githubAccessErrorMessage("github_not_linked"));
    expect(options?.action?.label).toBe("Connect GitHub");

    options?.action?.onClick();
    expect(mockSignIn).toHaveBeenCalledWith(
      "github",
      expect.objectContaining({ callbackUrl: window.location.href })
    );
  });

  it("offers Reconnect GitHub for github_reauth_required", () => {
    toastGithubAccessRefusal(
      { error: "github_reauth_required" },
      "Could not start audit run",
      APP_ON
    );

    const [message, options] = lastToast();
    expect(message).toBe(githubAccessErrorMessage("github_reauth_required"));
    expect(options?.action?.label).toBe("Reconnect GitHub");

    options?.action?.onClick();
    expect(mockSignIn).toHaveBeenCalledWith("github", expect.any(Object));
  });

  it("shows a refusal with no GitHub sign-in fix without an action", () => {
    toastGithubAccessRefusal(
      { error: "source_disconnected" },
      "Could not start audit run",
      APP_ON
    );

    // The message alone: no options, so no action button.
    expect(mockToastError).toHaveBeenLastCalledWith(
      githubAccessErrorMessage("source_disconnected")
    );
  });

  // The re-check answers a source error as { error: <sentence>, code }.
  it("reads the code before the message", () => {
    toastGithubAccessRefusal(
      {
        error: "This project used another user's GitHub App installation. Change its source, then re-check.",
        code: "installation_not_owned",
      },
      "Could not re-check finding",
      APP_ON
    );

    expect(lastToast()[0]).toBe(githubAccessErrorMessage("installation_not_owned"));
  });

  it("keeps the server's message for any other error", () => {
    toastGithubAccessRefusal(
      {
        error: "The re-check lost its lock before it finished, so no finding was changed. Try again.",
        code: "recheck_lock_lost",
      },
      "Could not re-check finding",
      APP_ON
    );

    expect(mockToastError).toHaveBeenLastCalledWith(
      "The re-check lost its lock before it finished, so no finding was changed. Try again."
    );
  });

  it("falls back when the response has no error", () => {
    toastGithubAccessRefusal(null, "Could not re-check finding", APP_ON);

    expect(mockToastError).toHaveBeenLastCalledWith("Could not re-check finding");
  });
});

// The six GITHUB_APP_* vars were removed after GitHub App projects existed.
// No GitHub sign-in is registered then: signIn("github") lands on the login
// form. The toast says what happened and offers no sign-in.
describe("toastGithubAccessRefusal with the GitHub App off", () => {
  beforeEach(() => {
    mockSignIn.mockReset();
    mockToastError.mockReset();
  });

  it.each(["github_not_linked", "github_reauth_required"])(
    "offers no GitHub sign-in for %s and says the App is off",
    (code) => {
      toastGithubAccessRefusal({ error: code }, "Could not start audit run", APP_OFF);

      expect(mockToastError).toHaveBeenCalledTimes(1);
      const [message, options] = mockToastError.mock.calls[0] as [
        string,
        { action?: unknown } | undefined,
      ];
      expect(options?.action).toBeUndefined();
      expect(message).toBe(githubAccessErrorMessage(code, { githubAppEnabled: false }));
      expect(message).toMatch(/GitHub App is off/i);
      expect(mockSignIn).not.toHaveBeenCalled();
    }
  );

  it("keeps the message of a refusal a sign-in does not fix", () => {
    toastGithubAccessRefusal({ error: "installation_suspended" }, "Could not start audit run", APP_OFF);

    expect(mockToastError).toHaveBeenLastCalledWith(
      githubAccessErrorMessage("installation_suspended")
    );
  });
});

describe("GithubAppOffBanner", () => {
  beforeEach(() => {
    mockSignIn.mockReset();
  });

  it("says the App is off, what to do, and offers Change source but no GitHub sign-in", () => {
    render(<GithubAppOffBanner project={project} />);

    expect(screen.getByText("The GitHub App is off on this instance.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "This project reads its repository through the GitHub App, so no audit can start. Ask your admin to turn the GitHub App back on, or change source to a token or a folder."
      )
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Change source/i })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Reinstall/i })).not.toBeInTheDocument();
  });

  it("offers only the token and the folder in Change source", async () => {
    render(<GithubAppOffBanner project={project} />);

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));

    expect(await screen.findByRole("button", { name: "GitHub token" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filesystem" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "GitHub App" })).not.toBeInTheDocument();
  });
});

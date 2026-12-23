import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import { SourcePicker } from "@/components/redesign/projects/new/source-picker";
import {
  InstallationPicker,
  type InstallationChoice,
} from "@/components/redesign/projects/new/installation-picker";
import { InstallationRepoPicker } from "@/components/redesign/projects/new/installation-repo-picker";
import { buildInstallUrl } from "@/lib/github/install-url";

function response(body: unknown, ok = true) {
  return {
    ok,
    json: async () => body,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

const PAT_DESCRIPTION = "Paste a personal access token, then pick a repo.";

function sourceButtons(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("button[data-source]"));
}

function sourceButton(source: string): HTMLElement {
  const button = document.querySelector<HTMLElement>(`button[data-source="${source}"]`);
  if (!button) throw new Error(`No source button with data-source="${source}"`);
  return button;
}

describe("SourcePicker", () => {
  it("renders all source options and emits the selected source", () => {
    const onSelect = vi.fn();

    render(
      <SourcePicker
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp
        githubAppEnabled
        canCreateGithubApp={false}
        onSelect={onSelect}
      />
    );

    fireEvent.click(sourceButton("github_app"));
    fireEvent.click(sourceButton("filesystem"));
    fireEvent.click(sourceButton("github_pat"));

    expect(onSelect).toHaveBeenNthCalledWith(1, "github_app");
    expect(onSelect).toHaveBeenNthCalledWith(2, "filesystem");
    expect(onSelect).toHaveBeenNthCalledWith(3, "github_pat");
  });

  // App configured: the App leads and is the recommended source; the PAT
  // stays available as the advanced path.
  it("leads with the recommended GitHub App when the instance has one", () => {
    render(
      <SourcePicker
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppEnabled
        canCreateGithubApp={false}
        onSelect={vi.fn()}
      />
    );

    expect(sourceButtons().map((button) => button.dataset.source)).toEqual([
      "github_app",
      "filesystem",
      "github_pat",
    ]);
    expect(sourceButton("github_app")).toHaveTextContent("GitHub App");
    expect(sourceButton("github_app")).toHaveTextContent("Recommended");
    expect(sourceButton("github_pat")).toHaveTextContent("Advanced: PAT");
    expect(sourceButton("github_pat")).toHaveTextContent(PAT_DESCRIPTION);
    expect(screen.queryByRole("link", { name: "Set up a GitHub App" })).not.toBeInTheDocument();
  });

  // App off: no source that cannot work, and nothing recommended. The PAT
  // card is the first one and carries its plain name.
  it("leads with the GitHub token and hides the App card when the instance has no App", () => {
    const onSelect = vi.fn();

    render(
      <SourcePicker
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppEnabled={false}
        canCreateGithubApp={false}
        onSelect={onSelect}
      />
    );

    expect(sourceButtons().map((button) => button.dataset.source)).toEqual([
      "github_pat",
      "filesystem",
    ]);
    const [first, second] = screen.getAllByRole("button");
    expect(first).toHaveAccessibleName(/^GitHub token/);
    expect(second).toHaveAccessibleName(/^Filesystem/);
    expect(screen.queryByRole("button", { name: /GitHub App/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Recommended")).not.toBeInTheDocument();
    expect(screen.queryByText(/Advanced: PAT/i)).not.toBeInTheDocument();
    expect(sourceButton("github_pat")).toHaveTextContent(PAT_DESCRIPTION);
    expect(screen.queryByRole("link", { name: "Set up a GitHub App" })).not.toBeInTheDocument();

    fireEvent.click(sourceButton("github_pat"));
    expect(onSelect).toHaveBeenCalledWith("github_pat");
  });

  it("links a super-admin to the App setup when the instance has no App", () => {
    render(
      <SourcePicker
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppEnabled={false}
        canCreateGithubApp
        onSelect={vi.fn()}
      />
    );

    expect(screen.getByRole("link", { name: "Set up a GitHub App" })).toHaveAttribute(
      "href",
      "/settings#integrations"
    );
    expect(sourceButtons().map((button) => button.dataset.source)).toEqual([
      "github_pat",
      "filesystem",
    ]);
    expect(screen.queryByText("Recommended")).not.toBeInTheDocument();
  });

  it("names the root that filesystem paths must stay inside", () => {
    render(
      <SourcePicker
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp
        githubAppEnabled
        canCreateGithubApp={false}
        onSelect={vi.fn()}
      />
    );

    expect(screen.getByRole("button", { name: /Filesystem/i })).toHaveTextContent("/srv/code");
  });

  // A disabled card must say what to set, not only that the source is off.
  it("disables filesystem and asks for FS_PROJECT_ROOT when the root is not set", () => {
    render(
      <SourcePicker
        filesystem={{ enabled: false, reason: "no_root" }}
        hasGithubApp={false}
        githubAppEnabled={false}
        canCreateGithubApp={false}
        onSelect={vi.fn()}
      />
    );

    const card = screen.getByRole("button", { name: /Filesystem/i });
    expect(card).toBeDisabled();
    expect(card).toHaveTextContent("Set FS_PROJECT_ROOT");
    expect(card).toHaveTextContent("restart VibeAudit");
  });

  it("disables filesystem and names ALLOW_FILESYSTEM_PROJECTS when it is turned off", () => {
    render(
      <SourcePicker
        filesystem={{ enabled: false, reason: "disabled" }}
        hasGithubApp={false}
        githubAppEnabled={false}
        canCreateGithubApp={false}
        onSelect={vi.fn()}
      />
    );

    const card = screen.getByRole("button", { name: /Filesystem/i });
    expect(card).toBeDisabled();
    expect(card).toHaveTextContent("ALLOW_FILESYSTEM_PROJECTS");
    expect(card).not.toHaveTextContent("worker");
  });
});

describe("InstallationPicker", () => {
  const installUrl = buildInstallUrl("example-app", "/projects/new");

  it("loads installations and returns the selected row", async () => {
    const onPick = vi.fn();
    global.fetch = vi.fn().mockResolvedValue(
      response({
        installations: [
          {
            id: "inst-1",
            installationId: "123",
            accountLogin: "octo-org",
            accountType: "Organization",
            repositories: [{ id: "repo-1" }],
          },
        ],
      })
    );

    render(<InstallationPicker installUrl={installUrl} onPick={onPick} />);

    expect(screen.getByText("Loading installations...")).toBeInTheDocument();
    fireEvent.click(await screen.findByText("@octo-org"));

    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: "inst-1", accountLogin: "octo-org" })
    );
  });

  it("shows installation fetch errors", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      response({ error: "GitHub is unavailable" }, false)
    );

    render(<InstallationPicker installUrl={installUrl} onPick={vi.fn()} />);

    expect(await screen.findByText("GitHub is unavailable")).toBeInTheDocument();
  });

  // A11y audit 2026-11-28 — H-02: a load error replaces the list, so it must
  // be announced, not only drawn.
  it("announces the installation fetch error", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      response({ error: "GitHub is unavailable" }, false)
    );

    render(<InstallationPicker installUrl={installUrl} onPick={vi.fn()} />);

    expect(await screen.findByText("GitHub is unavailable")).toHaveAttribute("role", "alert");
  });

  // Zero installations: the user needs a way to install the App from here,
  // and the install brings them back to /projects/new.
  it("links to the App install page when there are no installations", async () => {
    global.fetch = vi.fn().mockResolvedValue(response({ installations: [] }));

    render(<InstallationPicker installUrl={installUrl} onPick={vi.fn()} />);

    const link = await screen.findByRole("link", { name: "Install GitHub App" });
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute(
      "href",
      "https://github.com/apps/example-app/installations/new?state=%2Fprojects%2Fnew"
    );
  });

  // A caller without an install target gets no link: an <a> needs a real href.
  it("renders no install link when the caller has no install URL", async () => {
    global.fetch = vi.fn().mockResolvedValue(response({ installations: [] }));

    render(<InstallationPicker installUrl={null} onPick={vi.fn()} />);

    expect(await screen.findByText(/No GitHub App installations yet/)).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});

describe("InstallationRepoPicker", () => {
  const installation: InstallationChoice = {
    id: "inst-1",
    installationId: "123",
    accountLogin: "octo-org",
    accountType: "Organization",
    repositories: [],
  };

  it("loads repositories, fetches branches, and returns an App-backed repo", async () => {
    const onPick = vi.fn();
    global.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/repositories")) {
        return Promise.resolve(
          response({
            repositories: [
              {
                id: "1001",
                nameWithOwner: "octo-org/app",
                defaultBranch: "main",
                private: true,
              },
            ],
          })
        );
      }
      if (url.includes("/branches")) {
        return Promise.resolve(
          response({
            branches: [{ name: "main" }, { name: "release" }],
          })
        );
      }
      return Promise.resolve(response({}, false));
    });

    render(<InstallationRepoPicker installation={installation} onPick={onPick} />);

    fireEvent.click(await screen.findByRole("button", { name: /octo-org\/app/i }));

    await waitFor(() => {
      expect(onPick).toHaveBeenCalledWith(
        expect.objectContaining({
          repoType: "github_app",
          installationId: "inst-1",
          githubRepoId: "1001",
          branchOptions: ["main", "release"],
        })
      );
    });
  });

  it("uses the cached default branch, not the most-recent-commit branch from the API", async () => {
    const onPick = vi.fn();
    // The /branches endpoint sorts by commit recency, so a feature branch can
    // appear first. The picker must still pick the repo's GitHub default.
    global.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/repositories")) {
        return Promise.resolve(
          response({
            repositories: [
              {
                id: "2002",
                nameWithOwner: "octo-org/api",
                defaultBranch: "main",
                private: false,
              },
            ],
          })
        );
      }
      if (url.includes("/branches")) {
        return Promise.resolve(
          response({
            branches: [
              { name: "feature/wip" },
              { name: "main" },
              { name: "release" },
            ],
          })
        );
      }
      return Promise.resolve(response({}, false));
    });

    render(<InstallationRepoPicker installation={installation} onPick={onPick} />);

    fireEvent.click(await screen.findByRole("button", { name: /octo-org\/api/i }));

    await waitFor(() => {
      expect(onPick).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultBranch: "main",
          branchOptions: ["feature/wip", "main", "release"],
        })
      );
    });
  });
  // A11y audit 2026-11-28 — H-02.
  describe("inline errors", () => {
    const repo = { id: "1001", nameWithOwner: "octo-org/app", defaultBranch: "main", private: false };

    function mockInstallation(branches: () => Promise<unknown>) {
      global.fetch = vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/repositories")) {
          return Promise.resolve(response({ repositories: [repo] }));
        }
        return branches();
      }) as typeof fetch;
    }

    it("announces the repository load error", async () => {
      global.fetch = vi.fn().mockResolvedValue(
        response({ error: "Installation was removed" }, false)
      );

      render(<InstallationRepoPicker installation={installation} onPick={vi.fn()} />);

      expect(await screen.findByText("Installation was removed")).toHaveAttribute(
        "role",
        "alert"
      );
    });

    it("shows a branch load error inline and keeps the repository list, toast kept", async () => {
      mockInstallation(() => Promise.resolve(response({ error: "Branches are unavailable" }, false)));
      const onPick = vi.fn();
      render(<InstallationRepoPicker installation={installation} onPick={onPick} />);

      fireEvent.click(await screen.findByRole("button", { name: /octo-org\/app/i }));

      const alert = await screen.findByText("Branches are unavailable");
      expect(alert).toHaveAttribute("role", "alert");
      expect(toast.error).toHaveBeenCalledWith("Branches are unavailable");
      expect(screen.getByRole("button", { name: /octo-org\/app/i })).toBeInTheDocument();
      expect(onPick).not.toHaveBeenCalled();
    });

    it("shows a network failure of the branch load inline, toast kept", async () => {
      mockInstallation(() => Promise.reject(new TypeError("Failed to fetch")));
      render(<InstallationRepoPicker installation={installation} onPick={vi.fn()} />);

      fireEvent.click(await screen.findByRole("button", { name: /octo-org\/app/i }));

      const alert = await screen.findByText("Could not load branches");
      expect(alert).toHaveAttribute("role", "alert");
      expect(toast.error).toHaveBeenCalledWith("Could not load branches");
      // The loading line stops: the failure must not leave it spinning.
      expect(screen.queryByText("Loading branches...")).not.toBeInTheDocument();
    });

    it("clears the branch error when the user picks again", async () => {
      let calls = 0;
      mockInstallation(() => {
        calls += 1;
        return calls === 1
          ? Promise.resolve(response({ error: "Branches are unavailable" }, false))
          : new Promise(() => {});
      });
      render(<InstallationRepoPicker installation={installation} onPick={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: /octo-org\/app/i }));
      await screen.findByText("Branches are unavailable");

      fireEvent.click(screen.getByRole("button", { name: /octo-org\/app/i }));

      expect(screen.queryByText("Branches are unavailable")).not.toBeInTheDocument();
    });
  });
});

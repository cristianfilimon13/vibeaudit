import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPush = vi.hoisted(() => vi.fn());
const mockRefresh = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("@/components/redesign/projects/new/installation-picker", () => ({
  InstallationPicker: ({
    installUrl,
    onPick,
  }: {
    installUrl: string;
    onPick: (installation: unknown) => void;
  }) => (
    <div>
      <a href={installUrl}>Install GitHub App</a>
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
    </div>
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

// Radix Select does not open in jsdom; native selects stand in with the same
// accessible names and the same OpenRouter model cascade.
vi.mock("@/components/projects/engine-selector-admin", () => ({
  EngineSelectorAdmin: ({
    value,
    model,
    onChange,
    onModelChange,
  }: {
    value: string;
    model?: string;
    onChange: (value: string) => void;
    onModelChange?: (value: string) => void;
  }) => (
    <div>
      <select
        aria-label="Audit engine"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {["claude_sdk", "claude_api", "claude_cli", "codex_cli", "openrouter"].map(
          (engine) => (
            <option key={engine} value={engine}>
              {engine}
            </option>
          )
        )}
      </select>
      {value === "openrouter" && onModelChange ? (
        <select
          aria-label="OpenRouter model"
          value={model}
          onChange={(event) => onModelChange(event.target.value)}
        >
          <option value="xiaomi/mimo-v2.5-pro">MiMo V2.5 Pro</option>
          <option value="x-ai/grok-4.6">Grok 4.6</option>
        </select>
      ) : null}
    </div>
  ),
}));

import { NewProjectClient } from "@/app/(dashboard)/projects/new/new-project-client";
import { buildInstallUrl } from "@/lib/github/install-url";

const APP_SLUG = "example-app";

function sourceButton(source: string): HTMLElement {
  const button = document.querySelector<HTMLElement>(`button[data-source="${source}"]`);
  if (!button) throw new Error(`No source button with data-source="${source}"`);
  return button;
}

function response(body: unknown, ok = true) {
  return {
    ok,
    json: async () => body,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = vi.fn((input: string | URL) => {
    const url = String(input);
    if (url.startsWith("/api/audit/estimate-default")) {
      return Promise.resolve(
        response({
          usdEstimate: 1,
          usdLow: 0.5,
          usdHigh: 1.5,
          defaultCapUsd: 10,
        })
      );
    }
    if (url === "/api/projects") {
      return Promise.resolve(response({ id: "project-1", slug: "project-1" }));
    }
    return Promise.resolve(response({}, false));
  });
});

describe("NewProjectClient", () => {
  it("submits GitHub App projects with installation metadata", async () => {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp
        githubAppSlug={APP_SLUG}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    fireEvent.click(sourceButton("github_app"));
    fireEvent.click(await screen.findByRole("button", { name: "Pick installation" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick app repo" }));
    fireEvent.click(await screen.findByRole("button", { name: /Save & run/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/projects",
        expect.objectContaining({ method: "POST" })
      );
    });

    const projectCall = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      ([url]) => url === "/api/projects"
    );
    const body = JSON.parse(projectCall?.[1].body);
    expect(body).toEqual(
      expect.objectContaining({
        name: "app",
        repoPath: "https://github.com/acme/app",
        repoType: "github_app",
        installationId: "inst-1",
        githubRepoId: "1001",
        branch: "main",
      })
    );
    expect(mockPush).toHaveBeenCalledWith("/projects/project-1");
  });

  // The sidebar project list is rendered by the (dashboard) layout, which a
  // client navigation does not re-render. Without a refresh after the push,
  // the sidebar keeps showing the list from before the create.
  it("refreshes server components after navigating to the new project", async () => {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp
        githubAppSlug={APP_SLUG}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    fireEvent.click(sourceButton("github_app"));
    fireEvent.click(await screen.findByRole("button", { name: "Pick installation" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick app repo" }));
    fireEvent.click(await screen.findByRole("button", { name: /Save & run/i }));

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith("/projects/project-1");
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockRefresh.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockPush.mock.invocationCallOrder[0]
    );
  });

  // App off, regular user: only the sources that work, the PAT first, and no
  // copy that points at the App.
  it("offers the GitHub token first and no App when the instance has no App", () => {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppSlug={null}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    const sources = Array.from(
      document.querySelectorAll<HTMLElement>("button[data-source]")
    ).map((button) => button.dataset.source);
    expect(sources).toEqual(["github_pat", "filesystem"]);
    expect(sourceButton("github_pat")).toHaveAccessibleName(/^GitHub token/);
    expect(screen.queryByRole("button", { name: /GitHub App/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Recommended")).not.toBeInTheDocument();
    expect(screen.queryByText(/GitHub App is the usual path/)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Set up a GitHub App" })).not.toBeInTheDocument();
  });

  it("labels the PAT step as the GitHub token and opens the repo picker when the App is off", async () => {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppSlug={null}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    fireEvent.click(sourceButton("github_pat"));

    expect(
      await screen.findByRole("heading", { name: "Select a GitHub repository" })
    ).toBeInTheDocument();
    expect(screen.getByText("Repos your token can access")).toBeInTheDocument();
    expect(screen.getByText("GitHub token")).toBeInTheDocument();
    expect(screen.queryByText("Advanced PAT")).not.toBeInTheDocument();
  });

  // A11y L-03: the step state showed by icon and colour alone.
  it("exposes the setup steps as an ordered list with their state", async () => {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppSlug={null}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    const steps = () =>
      within(screen.getByRole("list", { name: "Setup" })).getAllByRole("listitem");
    expect(steps()).toHaveLength(3);
    expect(steps()[0]).toHaveAttribute("aria-current", "step");
    expect(steps()[1]).not.toHaveAttribute("aria-current");
    expect(steps()[1]).toHaveTextContent(/\(upcoming\)/);

    fireEvent.click(sourceButton("github_pat"));
    await screen.findByRole("heading", { name: "Select a GitHub repository" });

    expect(steps()[0]).toHaveTextContent(/\(completed\)/);
    expect(steps()[0]).not.toHaveAttribute("aria-current");
    expect(steps()[1]).toHaveAttribute("aria-current", "step");
    expect(steps()[2]).toHaveTextContent(/\(upcoming\)/);
  });

  // App off, super-admin: the instance can still get an App, through Settings.
  it("links a super-admin to the App setup when the instance has no App", () => {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppSlug={null}
        canCreateGithubApp
        engineChoice={null}
        autoStartEnabled
      />
    );

    expect(screen.getByRole("link", { name: "Set up a GitHub App" })).toHaveAttribute(
      "href",
      "/settings#integrations"
    );
    expect(screen.queryByRole("button", { name: /GitHub App/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/GitHub App is the usual path/)).not.toBeInTheDocument();
  });

  // App on, zero installations: the App stays the recommended source and the
  // installation step links to the real install page, which returns here.
  it("keeps the App first and links the install back to /projects/new when the App is on", async () => {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppSlug={APP_SLUG}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    const sources = Array.from(
      document.querySelectorAll<HTMLElement>("button[data-source]")
    ).map((button) => button.dataset.source);
    expect(sources).toEqual(["github_app", "filesystem", "github_pat"]);
    expect(sourceButton("github_app")).toHaveTextContent("Recommended");
    expect(sourceButton("github_pat")).toHaveAccessibleName(/^Advanced: PAT/);
    expect(screen.getByText(/GitHub App is the usual path/)).toBeInTheDocument();

    fireEvent.click(sourceButton("github_app"));

    expect(await screen.findByRole("link", { name: "Install GitHub App" })).toHaveAttribute(
      "href",
      buildInstallUrl(APP_SLUG, "/projects/new")
    );
  });

  it("labels the PAT step as the advanced PAT when the App is on", async () => {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp
        githubAppSlug={APP_SLUG}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    fireEvent.click(sourceButton("github_pat"));

    expect(await screen.findByText("Advanced PAT")).toBeInTheDocument();
    expect(screen.queryByText("GitHub token")).not.toBeInTheDocument();
  });

  it("creates a filesystem project from a folder picked in the browser", async () => {
    const baseFetch = global.fetch;
    global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      if (String(input) === "/api/projects/discover/filesystem") {
        return Promise.resolve(
          response({
            root: "/srv/code",
            path: "/srv/code",
            parent: null,
            entries: [{ name: "shop", path: "/srv/code/shop", isGitRepo: true }],
            truncated: false,
          })
        );
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppSlug={null}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    fireEvent.click(sourceButton("filesystem"));
    fireEvent.click(await screen.findByRole("button", { name: "Select shop" }));
    expect(screen.getByLabelText("Repository path")).toHaveValue("/srv/code/shop");

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: /Save & run/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/projects",
        expect.objectContaining({ method: "POST" })
      );
    });
    const projectCall = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      ([url]) => url === "/api/projects"
    );
    expect(JSON.parse(projectCall?.[1].body)).toEqual(
      expect.objectContaining({
        name: "shop",
        repoPath: "/srv/code/shop",
        repoType: "filesystem",
      })
    );
  });

  // A folder name may end in a space. The path the browser offers must reach
  // POST /api/projects byte for byte, or the project points at a sibling.
  it("keeps a picked folder path byte for byte, trailing space included", async () => {
    const baseFetch = global.fetch;
    global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      if (String(input) === "/api/projects/discover/filesystem") {
        return Promise.resolve(
          response({
            root: "/srv/code",
            path: "/srv/code",
            parent: null,
            entries: [
              { name: "shop", path: "/srv/code/shop", isGitRepo: true },
              { name: "shop ", path: "/srv/code/shop ", isGitRepo: true },
            ],
            truncated: false,
          })
        );
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppSlug={null}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    fireEvent.click(sourceButton("filesystem"));
    // The browser marks the trailing space with ␣, so the two rows differ.
    const plain = await screen.findByRole("button", { name: "Select shop" });
    const spaced = screen.getByRole("button", { name: "Select shop␣" });
    fireEvent.click(spaced);

    expect(spaced).toHaveAttribute("aria-pressed", "true");
    expect(plain).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: /Save & run/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/projects",
        expect.objectContaining({ method: "POST" })
      );
    });
    const projectCall = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      ([url]) => url === "/api/projects"
    );
    expect(JSON.parse(projectCall?.[1].body)).toEqual(
      expect.objectContaining({ repoPath: "/srv/code/shop ", repoType: "filesystem" })
    );
  });

  it("still trims a typed path", async () => {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp={false}
        githubAppSlug={null}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );

    fireEvent.click(sourceButton("filesystem"));
    fireEvent.change(screen.getByLabelText("Repository path"), {
      target: { value: "  /srv/code/shop  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: /Save & run/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/projects",
        expect.objectContaining({ method: "POST" })
      );
    });
    const projectCall = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      ([url]) => url === "/api/projects"
    );
    expect(JSON.parse(projectCall?.[1].body)).toEqual(
      expect.objectContaining({ repoPath: "/srv/code/shop" })
    );
  });

  // [Review] Back on the form step unmounts the form. Continue on the same
  // folder must keep the branch the user picked, not reset it to HEAD.
  describe("branch of a filesystem folder across Back", () => {
    const FOLDER_BRANCHES: Record<string, { branches: string[]; defaultBranch: string }> = {
      "/srv/code/shop": { branches: ["release", "work"], defaultBranch: "work" },
      "/srv/code/blog": { branches: ["main", "release"], defaultBranch: "main" },
    };

    beforeEach(() => {
      const baseFetch = global.fetch;
      global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/projects/discover/filesystem/branches") {
          const folder = FOLDER_BRANCHES[url.searchParams.get("path") ?? ""];
          return Promise.resolve(response({ isGitRepo: true, ...folder }));
        }
        return baseFetch(input, init);
      }) as typeof fetch;
    });

    async function openFolderForm(path: string) {
      fireEvent.change(screen.getByLabelText("Repository path"), {
        target: { value: path },
      });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      const select = await screen.findByRole("combobox", { name: "Branch" });
      await waitFor(() => expect(select).not.toHaveValue("main"));
      return select;
    }

    function renderWizard() {
      render(
        <NewProjectClient
          filesystem={{ enabled: true, root: "/srv/code" }}
          hasGithubApp={false}
          githubAppSlug={null}
          canCreateGithubApp={false}
          engineChoice={null}
          autoStartEnabled
        />
      );
      fireEvent.click(sourceButton("filesystem"));
    }

    it("keeps the picked branch after Back and Continue on the same folder", async () => {
      renderWizard();
      const select = await openFolderForm("/srv/code/shop");
      expect(select).toHaveValue("work");
      fireEvent.change(select, { target: { value: "release" } });

      fireEvent.click(screen.getByRole("button", { name: /back to repos/i }));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));

      const again = await screen.findByRole("combobox", { name: "Branch" });
      await waitFor(() => {
        const branchCalls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
          ([url]) => String(url).startsWith("/api/projects/discover/filesystem/branches")
        );
        expect(branchCalls).toHaveLength(2);
      });
      // Let the second branch fetch settle before the check.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(again).toHaveValue("release");
    });

    // [Review] Before the branches arrive the form still holds "main". A
    // save in that window would post a branch the user never saw chosen.
    it("keeps Save and Save & run off until the folder's branches load", async () => {
      const baseFetch = global.fetch;
      let releaseBranches: () => void = () => {};
      global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
        if (String(input).startsWith("/api/projects/discover/filesystem/branches")) {
          return new Promise((resolve) => {
            releaseBranches = () =>
              resolve(response({ isGitRepo: true, ...FOLDER_BRANCHES["/srv/code/shop"] }));
          });
        }
        return baseFetch(input, init);
      }) as typeof fetch;

      renderWizard();
      fireEvent.change(screen.getByLabelText("Repository path"), {
        target: { value: "/srv/code/shop" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));

      const saveAndRun = await screen.findByRole("button", { name: /Save & run/i });
      const save = screen.getByRole("button", { name: /^Save$/ });
      expect(saveAndRun).toBeDisabled();
      expect(save).toBeDisabled();

      releaseBranches();
      const select = await screen.findByRole("combobox", { name: "Branch" });
      await waitFor(() => expect(select).toHaveValue("work"));
      expect(saveAndRun).toBeEnabled();
      expect(save).toBeEnabled();
    });

    it("selects the checked-out branch of a different folder after Back", async () => {
      renderWizard();
      const select = await openFolderForm("/srv/code/shop");
      fireEvent.change(select, { target: { value: "release" } });

      fireEvent.click(screen.getByRole("button", { name: /back to repos/i }));
      fireEvent.change(screen.getByLabelText("Repository path"), {
        target: { value: "/srv/code/blog" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));

      const again = await screen.findByRole("combobox", { name: "Branch" });
      await waitFor(() => expect(again).toHaveValue("main"));
    });
  });
});

describe("NewProjectClient — Save and Save & run", () => {
  function renderAtConfirmStep(
    props: Partial<{
      engineChoice: { defaultEngine: "claude_cli" | "codex_cli" | "openrouter" } | null;
      autoStartEnabled: boolean;
    }> = {}
  ) {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp
        githubAppSlug={APP_SLUG}
        canCreateGithubApp={false}
        engineChoice={props.engineChoice ?? null}
        autoStartEnabled={props.autoStartEnabled ?? true}
      />
    );
    fireEvent.click(sourceButton("github_app"));
    fireEvent.click(screen.getByRole("button", { name: "Pick installation" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick app repo" }));
  }

  function projectBodies(): Record<string, unknown>[] {
    return (global.fetch as ReturnType<typeof vi.fn>).mock.calls
      .filter(([url]) => url === "/api/projects")
      .map(([, init]) => JSON.parse((init as RequestInit).body as string));
  }

  it("saves the project with no run and no engine", async () => {
    renderAtConfirmStep({ engineChoice: { defaultEngine: "codex_cli" } });

    fireEvent.click(await screen.findByRole("button", { name: /^Save$/ }));

    await waitFor(() => expect(projectBodies()).toHaveLength(1));
    const [body] = projectBodies();
    expect(body.autoStartFirstAudit).toBe(false);
    expect(body).not.toHaveProperty("engine");
    expect(body).not.toHaveProperty("engineModel");
  });

  it("saves and starts the first audit", async () => {
    renderAtConfirmStep();

    fireEvent.click(await screen.findByRole("button", { name: /Save & run/i }));

    await waitFor(() => expect(projectBodies()).toHaveLength(1));
    expect(projectBodies()[0].autoStartFirstAudit).toBe(true);
  });

  it("has no auto-start checkbox any more", async () => {
    renderAtConfirmStep();

    await screen.findByRole("button", { name: /Save & run/i });
    expect(screen.queryByLabelText(/Auto-start first audit/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Create project/i })).toBeNull();
  });

  it("shows only Save when the server has auto-start off", async () => {
    renderAtConfirmStep({
      engineChoice: { defaultEngine: "codex_cli" },
      autoStartEnabled: false,
    });

    expect(await screen.findByRole("button", { name: /^Save$/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save & run/i })).toBeNull();
    // No run, so no engine to pick either.
    expect(screen.queryByRole("combobox", { name: "Audit engine" })).toBeNull();
  });

  it("shows no engine picker and sends no engine without engine choice", async () => {
    renderAtConfirmStep({ engineChoice: null });

    fireEvent.click(await screen.findByRole("button", { name: /Save & run/i }));

    expect(screen.queryByRole("combobox", { name: "Audit engine" })).toBeNull();
    await waitFor(() => expect(projectBodies()).toHaveLength(1));
    expect(projectBodies()[0]).not.toHaveProperty("engine");
  });

  it("starts the picker on the configured engine and sends the picked one with Save & run", async () => {
    renderAtConfirmStep({ engineChoice: { defaultEngine: "codex_cli" } });

    const picker = await screen.findByRole("combobox", { name: "Audit engine" });
    expect(picker).toHaveValue("codex_cli");
    expect(screen.getByText(/Only Save & run uses this engine/i)).toBeInTheDocument();

    fireEvent.change(picker, { target: { value: "claude_cli" } });
    fireEvent.click(screen.getByRole("button", { name: /Save & run/i }));

    await waitFor(() => expect(projectBodies()).toHaveLength(1));
    const [body] = projectBodies();
    expect(body.engine).toBe("claude_cli");
    expect(body).not.toHaveProperty("engineModel");
  });

  it("sends the OpenRouter model with an OpenRouter run", async () => {
    renderAtConfirmStep({ engineChoice: { defaultEngine: "openrouter" } });

    fireEvent.change(await screen.findByRole("combobox", { name: "OpenRouter model" }), {
      target: { value: "x-ai/grok-4.6" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save & run/i }));

    await waitFor(() => expect(projectBodies()).toHaveLength(1));
    const [body] = projectBodies();
    expect(body.engine).toBe("openrouter");
    expect(body.engineModel).toBe("x-ai/grok-4.6");
  });

  it("estimates the cost of the picked OpenRouter model", async () => {
    renderAtConfirmStep({ engineChoice: { defaultEngine: "claude_cli" } });

    fireEvent.change(await screen.findByRole("combobox", { name: "Audit engine" }), {
      target: { value: "openrouter" },
    });
    fireEvent.change(await screen.findByRole("combobox", { name: "OpenRouter model" }), {
      target: { value: "x-ai/grok-4.6" },
    });

    await waitFor(() =>
      expect(global.fetch).toHaveBeenLastCalledWith(
        "/api/audit/estimate-default?engine=openrouter&engineModel=x-ai%2Fgrok-4.6"
      )
    );
  });

  it.each([
    { button: /^Save$/, run: false },
    { button: /Save & run/i, run: true },
  ])(
    "repeats the clicked choice (run: $run) when the duplicate banner is confirmed",
    async ({ button, run }) => {
      let calls = 0;
      const baseFetch = global.fetch;
      global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
        if (String(input) === "/api/projects") {
          calls += 1;
          return Promise.resolve(
            calls === 1
              ? response({
                  warning: "duplicate_repo",
                  existingSlug: "old-app",
                  existingName: "Old App",
                })
              : response({ id: "project-1", slug: "project-1" })
          );
        }
        return baseFetch(input, init);
      }) as typeof fetch;

      renderAtConfirmStep();
      fireEvent.click(await screen.findByRole("button", { name: button }));
      fireEvent.click(await screen.findByRole("button", { name: /Create anyway/i }));

      await waitFor(() => expect(projectBodies()).toHaveLength(2));
      const [first, second] = projectBodies();
      expect(first.autoStartFirstAudit).toBe(run);
      expect(second.autoStartFirstAudit).toBe(run);
      expect(second.confirmDuplicate).toBe(true);
    }
  );
});

// A11y audit 2026-11-28 — H-02 (errors stay on screen and are linked to the
// field), M-08 (focus follows a step change) and M-09 (eyebrow contrast).
describe("NewProjectClient — accessibility", () => {
  const baseFetchBeforeEach = () => global.fetch;

  beforeEach(() => {
    const baseFetch = baseFetchBeforeEach();
    // An empty folder listing: the browser shows a status line, no error alert.
    global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      if (String(input) === "/api/projects/discover/filesystem") {
        return Promise.resolve(
          response({ root: "/srv/code", path: "/srv/code", parent: null, entries: [], truncated: false })
        );
      }
      return baseFetch(input, init);
    }) as typeof fetch;
  });

  function renderWizard() {
    render(
      <NewProjectClient
        filesystem={{ enabled: true, root: "/srv/code" }}
        hasGithubApp
        githubAppSlug={APP_SLUG}
        canCreateGithubApp={false}
        engineChoice={null}
        autoStartEnabled
      />
    );
  }

  function renderAtConfirmStep() {
    renderWizard();
    fireEvent.click(sourceButton("github_app"));
    fireEvent.click(screen.getByRole("button", { name: "Pick installation" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick app repo" }));
  }

  /** The `role="alert"` element that holds `text`. */
  function alertWith(text: string): HTMLElement {
    const node = screen.getByText(text);
    expect(node).toHaveAttribute("role", "alert");
    return node;
  }

  function failProjectCreate(reply: () => Promise<unknown>) {
    const baseFetch = global.fetch;
    global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      if (String(input) === "/api/projects") return reply();
      return baseFetch(input, init);
    }) as typeof fetch;
  }

  describe("H-02 · inline errors", () => {
    it("shows the empty-path error inline and links it to the path input, toast kept", async () => {
      renderWizard();
      fireEvent.click(sourceButton("filesystem"));

      fireEvent.click(screen.getByRole("button", { name: "Continue" }));

      const alert = await screen.findByText("Enter a repository path");
      expect(alert).toHaveAttribute("role", "alert");
      const input = screen.getByLabelText("Repository path");
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input).toHaveAttribute("aria-describedby", alert.id);
      expect(toast.error).toHaveBeenCalledWith("Enter a repository path");
    });

    it("clears the empty-path error and the field link when the path is valid", async () => {
      renderWizard();
      fireEvent.click(sourceButton("filesystem"));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Enter a repository path");

      fireEvent.change(screen.getByLabelText("Repository path"), {
        target: { value: "/srv/code/shop" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));

      await screen.findByRole("button", { name: /Save & run/i });
      expect(screen.queryByText("Enter a repository path")).not.toBeInTheDocument();
    });

    it("drops the field link when the user edits the path after the error", async () => {
      renderWizard();
      fireEvent.click(sourceButton("filesystem"));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Enter a repository path");

      fireEvent.change(screen.getByLabelText("Repository path"), { target: { value: "/srv" } });

      expect(screen.queryByText("Enter a repository path")).not.toBeInTheDocument();
      const input = screen.getByLabelText("Repository path");
      expect(input).not.toHaveAttribute("aria-invalid");
      expect(input).not.toHaveAttribute("aria-describedby");
    });

    it("drops the empty-path error when the user picks a folder in the browser", async () => {
      const baseFetch = global.fetch;
      global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
        if (String(input) === "/api/projects/discover/filesystem") {
          return Promise.resolve(
            response({
              root: "/srv/code",
              path: "/srv/code",
              parent: null,
              entries: [{ name: "shop", path: "/srv/code/shop", isGitRepo: true }],
              truncated: false,
            })
          );
        }
        return baseFetch(input, init);
      }) as typeof fetch;
      renderWizard();
      fireEvent.click(sourceButton("filesystem"));
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Enter a repository path");

      fireEvent.click(await screen.findByRole("button", { name: "Select shop" }));

      const input = screen.getByLabelText("Repository path");
      expect(input).toHaveValue("/srv/code/shop");
      expect(screen.queryByText("Enter a repository path")).not.toBeInTheDocument();
      expect(input).not.toHaveAttribute("aria-invalid");
      expect(input).not.toHaveAttribute("aria-describedby");
    });

    it("shows a network error inline, toast kept", async () => {
      failProjectCreate(() => Promise.reject(new TypeError("Failed to fetch")));
      renderAtConfirmStep();

      fireEvent.click(await screen.findByRole("button", { name: /^Save$/ }));

      await screen.findByText("Network error while creating project — try again");
      alertWith("Network error while creating project — try again");
      expect(toast.error).toHaveBeenCalledWith(
        "Network error while creating project — try again"
      );
    });

    it("shows the server's create error inline, toast kept", async () => {
      failProjectCreate(() => Promise.resolve(response({ error: "Repository is private" }, false)));
      renderAtConfirmStep();

      fireEvent.click(await screen.findByRole("button", { name: /^Save$/ }));

      await screen.findByText("Repository is private");
      alertWith("Repository is private");
      expect(toast.error).toHaveBeenCalledWith("Repository is private");
    });

    it("falls back to a fixed message when the server sends no reason", async () => {
      failProjectCreate(() => Promise.resolve(response({}, false)));
      renderAtConfirmStep();

      fireEvent.click(await screen.findByRole("button", { name: /^Save$/ }));

      await screen.findByText("Could not create project");
      alertWith("Could not create project");
    });

    it("clears the create error when the user retries", async () => {
      let calls = 0;
      failProjectCreate(() => {
        calls += 1;
        return Promise.resolve(
          calls === 1
            ? response({ error: "Repository is private" }, false)
            : response({
                warning: "duplicate_repo",
                existingSlug: "old-app",
                existingName: "Old App",
              })
        );
      });
      renderAtConfirmStep();

      fireEvent.click(await screen.findByRole("button", { name: /^Save$/ }));
      await screen.findByText("Repository is private");

      fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));

      await screen.findByRole("button", { name: /Create anyway/i });
      expect(screen.queryByText("Repository is private")).not.toBeInTheDocument();
    });

    it("clears the create error when the user changes step", async () => {
      failProjectCreate(() => Promise.resolve(response({ error: "Repository is private" }, false)));
      renderAtConfirmStep();
      fireEvent.click(await screen.findByRole("button", { name: /^Save$/ }));
      await screen.findByText("Repository is private");

      fireEvent.click(screen.getByRole("button", { name: /back to repos/i }));
      fireEvent.click(screen.getByRole("button", { name: "Pick app repo" }));

      expect(await screen.findByRole("button", { name: /^Save$/ })).toBeInTheDocument();
      expect(screen.queryByText("Repository is private")).not.toBeInTheDocument();
    });
  });

  describe("M-08 · focus after a step change", () => {
    it("leaves focus alone on the first render", () => {
      renderWizard();

      expect(screen.getByRole("heading", { level: 2, name: "Pick a source" })).not.toHaveFocus();
      expect(document.body).toHaveFocus();
    });

    it("moves focus to the heading of each new step", () => {
      renderWizard();

      fireEvent.click(sourceButton("github_app"));
      expect(
        screen.getByRole("heading", { level: 2, name: "Select a GitHub installation" })
      ).toHaveFocus();

      fireEvent.click(screen.getByRole("button", { name: "Pick installation" }));
      expect(
        screen.getByRole("heading", { level: 2, name: "Select a GitHub repository" })
      ).toHaveFocus();

      fireEvent.click(screen.getByRole("button", { name: "Pick app repo" }));
      expect(screen.getByRole("heading", { level: 2, name: "Confirm scope" })).toHaveFocus();

      fireEvent.click(screen.getByRole("button", { name: /back to repos/i }));
      expect(
        screen.getByRole("heading", { level: 2, name: "Select a GitHub repository" })
      ).toHaveFocus();
    });

    it("moves focus to the form step after the folder Continue", async () => {
      renderWizard();
      fireEvent.click(sourceButton("filesystem"));
      fireEvent.change(screen.getByLabelText("Repository path"), {
        target: { value: "/srv/code/shop" },
      });

      fireEvent.click(screen.getByRole("button", { name: "Continue" }));

      expect(await screen.findByRole("heading", { level: 2, name: "Confirm scope" })).toHaveFocus();
    });
  });

  describe("M-09 · eyebrow contrast in both themes", () => {
    function expectReadableAmber(node: HTMLElement) {
      expect(node).toHaveClass("text-amber-700", "dark:text-amber-400");
      expect(node).not.toHaveClass("text-amber-500");
    }

    it("uses amber-700 / dark amber-400 on the Tip and step labels", () => {
      renderWizard();
      expectReadableAmber(screen.getByText("Tip"));
      expectReadableAmber(screen.getByText("Step 1 of 3"));

      fireEvent.click(sourceButton("github_app"));
      expectReadableAmber(screen.getByText("Step 2 of 3"));

      fireEvent.click(screen.getByRole("button", { name: "Pick installation" }));
      fireEvent.click(screen.getByRole("button", { name: "Pick app repo" }));
      expectReadableAmber(screen.getByText("Step 3 of 3"));
    });
  });
});

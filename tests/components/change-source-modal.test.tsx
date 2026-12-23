import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockToastSuccess = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({
  toast: { success: (...args: unknown[]) => mockToastSuccess(...args), error: vi.fn() },
}));

vi.mock("@/components/redesign/projects/new/installation-picker", () => ({
  InstallationPicker: ({ installUrl }: { installUrl: string | null }) => (
    <div>
      Installation picker
      {installUrl ? <a href={installUrl}>Install the GitHub App</a> : null}
    </div>
  ),
}));

vi.mock("@/components/redesign/projects/new/installation-repo-picker", () => ({
  InstallationRepoPicker: () => <div>Repository picker</div>,
}));

import { ChangeSourceModal } from "@/components/redesign/projects/settings/change-source-modal";

const project = {
  id: "project-1",
  repoType: "github_pat",
  repoPath: "https://github.com/acme/app",
  installationId: null,
  githubRepoId: null,
};

const APP_SLUG = "vibeaudit-test";

function sourceOptionNames() {
  return ["GitHub App", "Advanced PAT", "GitHub token", "Filesystem"].filter(
    (name) => screen.queryByRole("button", { name }) !== null
  );
}

function response(body: unknown, ok = true) {
  return {
    ok,
    json: async () => body,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ChangeSourceModal", () => {
  it("opens with the current source pre-selected", async () => {
    render(<ChangeSourceModal project={project} githubAppSlug={APP_SLUG} />);

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));

    expect(await screen.findByText("Change project source")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Advanced PAT" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByText(/Next audit may take a minute longer/)).toBeInTheDocument();
  });

  it("shows audit_in_progress inline and disables confirm", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      response({ error: "audit_in_progress" }, false)
    );
    render(<ChangeSourceModal project={project} githubAppSlug={APP_SLUG} />);

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm source" }));

    expect(
      await screen.findByText(/An audit is already in progress/)
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm source" })).toBeDisabled();
  });

  it("shows different_repo help text inline", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      response({ error: "different_repo" }, false)
    );
    render(<ChangeSourceModal project={project} githubAppSlug={APP_SLUG} />);

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm source" }));

    expect(
      await screen.findByText(
        "Source SWAP only works for the same repository — create a new project for a different one."
      )
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm source" })).not.toBeDisabled();
  });

  // A11y H-02: the inline error is announced, and a blocking error is not tied
  // to the repository field while a field error is.
  it("announces the in-progress error without marking the repository field", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      response({ error: "audit_in_progress" }, false)
    );
    render(<ChangeSourceModal project={project} githubAppSlug={APP_SLUG} />);

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm source" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("An audit is already in progress");
    const field = screen.getByLabelText("Repository URL");
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(field).not.toHaveAttribute("aria-describedby");
  });

  it("announces the different-repo error and links it to the repository field", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      response({ error: "different_repo" }, false)
    );
    render(<ChangeSourceModal project={project} githubAppSlug={APP_SLUG} />);

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm source" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Source SWAP only works for the same repository");
    const field = screen.getByLabelText("Repository URL");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAttribute("aria-describedby", alert.id);
  });

  it("closes optimistically and announces success", async () => {
    const onUpdated = vi.fn();
    global.fetch = vi.fn().mockResolvedValue(response({ project: { id: "project-1" } }));
    render(<ChangeSourceModal project={project} githubAppSlug={APP_SLUG} onUpdated={onUpdated} />);

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm source" }));

    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith("Source updated");
    });
    expect(onUpdated).toHaveBeenCalled();
  });

  it("offers no GitHub App option while the App is off, and leads with the token", async () => {
    render(<ChangeSourceModal project={project} githubAppSlug={null} />);

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));
    expect(await screen.findByText("Change project source")).toBeInTheDocument();

    expect(sourceOptionNames()).toEqual(["GitHub token", "Filesystem"]);
    expect(screen.getByRole("button", { name: "GitHub token" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.queryByText("Installation picker")).not.toBeInTheDocument();
  });

  it("moves an App project to the token while the App is off", async () => {
    render(
      <ChangeSourceModal
        project={{ ...project, repoType: "github_app", repoPath: "acme/app" }}
        githubAppSlug={null}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));
    expect(await screen.findByText("Change project source")).toBeInTheDocument();

    expect(screen.getByRole("button", { name: "GitHub token" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.queryByText("Installation picker")).not.toBeInTheDocument();
    expect(screen.getByText("Repository URL")).toBeInTheDocument();
  });

  it("links the App install back to this page while the App is on", async () => {
    render(<ChangeSourceModal project={project} githubAppSlug={APP_SLUG} />);

    fireEvent.click(screen.getByRole("button", { name: /Change source/i }));
    expect(sourceOptionNames()).toEqual(["GitHub App", "Advanced PAT", "Filesystem"]);
    fireEvent.click(await screen.findByRole("button", { name: "GitHub App" }));

    const install = screen.getByRole("link", { name: "Install the GitHub App" });
    const url = new URL(install.getAttribute("href")!);
    expect(url.origin + url.pathname).toBe(
      `https://github.com/apps/${APP_SLUG}/installations/new`
    );
    expect(url.searchParams.get("state")).toBe(
      `${window.location.pathname}${window.location.search}${window.location.hash}`
    );
  });
});

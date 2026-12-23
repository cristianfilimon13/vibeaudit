import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RepoForm, type RepoFormValues } from "@/components/redesign/projects/new/repo-form";
import type { PickedRepo } from "@/components/redesign/projects/new/repo-picker";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const fetchMock = vi.fn();

describe("RepoForm", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    vi.mocked(toast.error).mockClear();
    fetchMock.mockImplementation((input: string) => {
      if (input.startsWith("/api/projects/discover/filesystem/branches")) {
        const isGitRepo = input.includes(encodeURIComponent("/srv/code/vibeaudit-oss"));
        return Promise.resolve({
          ok: true,
          json: async () =>
            isGitRepo
              ? { isGitRepo: true, branches: ["release", "work"], defaultBranch: "work" }
              : { isGitRepo: false, branches: [], defaultBranch: null },
        });
      }
      if (input.startsWith("/api/projects/discover/github/branches")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            branches: Array.from({ length: 55 }, (_, index) => `branch-${index}`),
            defaultBranch: "branch-0",
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          usdEstimate: 12,
          usdLow: 6,
          usdHigh: 18,
          defaultCapUsd: 10,
        }),
      });
    });
  });

  it("loads branches, exposes branch search, enables byok with no plan, and shows cap warning", async () => {
    const onChange = vi.fn();
    render(
      <RepoForm
        repo={{
          name: "app",
          nameWithOwner: "acme/app",
          repoPath: "https://github.com/acme/app",
          defaultBranch: "main",
          language: "TypeScript",
          sizeKb: 100,
          updatedAt: null,
          stars: 0,
        }}
        values={{
          name: "App",
          branch: "main",
          monthlyUsdCap: "5",
          useByok: false,
        }}
        onChange={onChange}
      />
    );

    // Branch search appears outside the Advanced disclosure once branches load (>50).
    expect(await screen.findByLabelText(/Search branches/i)).toBeInTheDocument();

    // Open the Advanced disclosure to assert the cap-preview UI.
    const advancedSummary = screen.getByText(/^Advanced$/);
    fireEvent.click(advancedSummary);

    expect(
      await screen.findByText(/Loading estimate|Estimated audit/i),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/Use your own Anthropic key/i)).toBeEnabled();
    expect(screen.queryByText(/plan only/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(/Estimate is above your 30-day cap/i),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Branch" }), {
      target: { value: "branch-3" },
    });
    expect(onChange).toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText(/Use your own Anthropic key/i));
    expect(onChange).toHaveBeenCalledWith({ useByok: true });
  });

  // [Bug] The wizard kept "main" for a filesystem repo whose branches are
  // `work` and `release`, and the first run failed with branch_not_found.
  describe("filesystem repo", () => {
    function fsRepo(repoPath: string): PickedRepo {
      return {
        name: "vibeaudit-oss",
        nameWithOwner: repoPath,
        repoPath,
        defaultBranch: "main",
        language: null,
        sizeKb: 0,
        updatedAt: null,
        stars: 0,
        repoType: "filesystem",
      };
    }

    function StatefulForm({
      repo,
      branch = "main",
      keepBranch,
    }: {
      repo: PickedRepo;
      branch?: string;
      keepBranch?: boolean;
    }) {
      const [values, setValues] = useState<RepoFormValues>({
        name: "vibeaudit-oss",
        branch,
        monthlyUsdCap: "",
        useByok: false,
      });
      return (
        <RepoForm
          repo={repo}
          values={values}
          keepBranch={keepBranch}
          onChange={(patch) => setValues((current) => ({ ...current, ...patch }))}
        />
      );
    }

    // [Review] Back → Continue mounts the form again with the user's branch.
    it("keeps the branch it is told to keep while the folder has it", async () => {
      render(
        <StatefulForm repo={fsRepo("/srv/code/vibeaudit-oss")} branch="release" keepBranch />
      );

      const select = await screen.findByRole("combobox", { name: "Branch" });
      expect(await screen.findByRole("option", { name: "work" })).toBeInTheDocument();
      expect(select).toHaveValue("release");
    });

    it("selects the checked-out branch when the folder no longer has the kept one", async () => {
      render(
        <StatefulForm repo={fsRepo("/srv/code/vibeaudit-oss")} branch="gone" keepBranch />
      );

      const select = await screen.findByRole("combobox", { name: "Branch" });
      await waitFor(() => expect(select).toHaveValue("work"));
    });

    it("selects the checked-out branch of a git folder and lists only its branches", async () => {
      render(<StatefulForm repo={fsRepo("/srv/code/vibeaudit-oss")} />);

      const select = await screen.findByRole("combobox", { name: "Branch" });
      expect(await screen.findByRole("option", { name: "work" })).toBeInTheDocument();
      expect(select).toHaveValue("work");
      const options = screen
        .getAllByRole("option")
        .map((option) => option.textContent);
      expect(options.sort()).toEqual(["release", "work"]);
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/projects/discover/filesystem/branches?path=${encodeURIComponent("/srv/code/vibeaudit-oss")}`
      );
    });

    it("keeps a free branch input for a folder without git", async () => {
      render(<StatefulForm repo={fsRepo("/srv/code/plain-folder")} />);

      expect(await screen.findByLabelText("Branch")).toHaveValue("main");
      expect(screen.queryByRole("combobox", { name: "Branch" })).not.toBeInTheDocument();
    });
  });
  // A11y audit 2026-11-28 — H-02: the toast fades. The error stays beside the
  // branch field, announced, and the field points at it.
  describe("branch load error", () => {
    const githubRepo: PickedRepo = {
      name: "app",
      nameWithOwner: "acme/app",
      repoPath: "https://github.com/acme/app",
      defaultBranch: "main",
      language: null,
      sizeKb: 100,
      updatedAt: null,
      stars: 0,
    };
    const values: RepoFormValues = { name: "App", branch: "main", monthlyUsdCap: "", useByok: false };

    function failBranches(body: unknown) {
      const base = fetchMock.getMockImplementation();
      fetchMock.mockImplementation((input: string, init?: unknown) =>
        input.startsWith("/api/projects/discover/github/branches")
          ? Promise.resolve({ ok: false, json: async () => body })
          : base?.(input, init)
      );
    }

    it("shows the error inline, linked to the branch input, toast kept", async () => {
      failBranches({ error: "GitHub rate limit hit" });
      render(<RepoForm repo={githubRepo} values={values} onChange={vi.fn()} />);

      const alert = await screen.findByText("GitHub rate limit hit");
      expect(alert).toHaveAttribute("role", "alert");
      expect(screen.getByLabelText("Branch")).toHaveAttribute("aria-describedby", alert.id);
      expect(toast.error).toHaveBeenCalledWith("GitHub rate limit hit");
    });

    it("falls back to a fixed message when the server sends no reason", async () => {
      failBranches({});
      render(<RepoForm repo={githubRepo} values={values} onChange={vi.fn()} />);

      expect(await screen.findByText("Could not load branches")).toHaveAttribute("role", "alert");
    });

    // The wizard already tells the user to add a token. No second message.
    it("shows nothing when the cause is a missing GitHub token", async () => {
      failBranches({ error: "No token", code: "NO_GITHUB_TOKEN" });
      render(<RepoForm repo={githubRepo} values={values} onChange={vi.fn()} />);

      expect(await screen.findByLabelText("Branch")).toHaveValue("main");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
    });
  });
});

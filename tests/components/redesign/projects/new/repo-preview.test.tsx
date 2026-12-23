import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RepoPreview } from "@/components/redesign/projects/new/repo-preview";

const baseRepo = {
  name: "app",
  nameWithOwner: "acme/app",
  repoPath: "https://github.com/acme/app",
  defaultBranch: "main",
  language: "TypeScript",
  updatedAt: "2026-05-20T00:00:00.000Z",
  stars: 10,
  sizeKb: 400_000,
};

describe("RepoPreview", () => {
  it("shows no warning below 500 MB", () => {
    render(<RepoPreview repo={baseRepo} />);
    expect(screen.queryByText(/Large repository/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Too large/i)).not.toBeInTheDocument();
  });

  it("shows a warning above 500 MB", () => {
    render(<RepoPreview repo={{ ...baseRepo, sizeKb: 600_000 }} />);
    expect(screen.getByText(/Large repository/i)).toBeInTheDocument();
  });

  it("shows a hard error above 2 GB", () => {
    render(<RepoPreview repo={{ ...baseRepo, sizeKb: 2_500_000 }} />);
    expect(screen.getByText(/Too large/i)).toBeInTheDocument();
  });
  // A11y audit 2026-11-28 — M-03: the notice mounts with the step, so a screen
  // reader needs a role to announce it. M-09: light-only text is unreadable on
  // the dark tint (2.5:1 and 2.2:1), so each colour needs a dark variant.
  describe("size notices", () => {
    it("announces the size warning politely and keeps it readable in both themes", () => {
      render(<RepoPreview repo={{ ...baseRepo, sizeKb: 600_000 }} />);

      const warning = screen.getByRole("status");
      expect(warning).toHaveTextContent(/Large repository/i);
      expect(warning).toHaveClass("text-amber-800", "dark:text-amber-200");
    });

    it("announces the too-large error at once and keeps it readable in both themes", () => {
      render(<RepoPreview repo={{ ...baseRepo, sizeKb: 2_500_000 }} />);

      const error = screen.getByRole("alert");
      expect(error).toHaveTextContent(/Too large/i);
      expect(error).toHaveClass("text-red-800", "dark:text-red-300");
    });

    it("renders no live region when the size is fine", () => {
      render(<RepoPreview repo={baseRepo} />);

      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });
});

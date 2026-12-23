import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A11y M-03 (2026-12-01 audit): these loading and empty states were plain
// containers. Each one now sits in a `role="status"` region that stays mounted
// while its text changes: a region that mounts with its text is not announced
// reliably.

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next-auth/react", () => ({ signIn: vi.fn() }));

import { InstallationPicker } from "@/components/redesign/projects/new/installation-picker";
import { InstallationRepoPicker } from "@/components/redesign/projects/new/installation-repo-picker";
import { RepoPicker } from "@/components/redesign/projects/new/repo-picker";
import { ConnectedAccountsCard } from "@/components/settings/connected-accounts-card";
import { GithubIntegrationCard } from "@/components/settings/github-integration-card";

class MockIntersectionObserver {
  observe() {}
  disconnect() {}
}

type Reply = { ok: boolean; json: () => Promise<unknown> };

/** A fetch that answers only when the test says so. */
function heldFetch() {
  const waiting: Array<{ url: string; answer: (reply: Reply) => void }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string) =>
        new Promise<Reply>((resolve) => waiting.push({ url: String(url), answer: resolve }))
    )
  );
  return async (body: (url: string) => unknown) => {
    await act(async () => {
      for (const { url, answer } of waiting.splice(0)) {
        answer({ ok: true, json: async () => body(url) });
      }
    });
  };
}

const installation = {
  id: "i1",
  installationId: "123",
  accountLogin: "acme",
  accountType: "Organization",
  repositories: [],
};

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
});

describe("loading and empty states", () => {
  it("PAT repositories: one region goes from loading to empty", async () => {
    const reply = heldFetch();
    render(<RepoPicker onPick={() => {}} />);
    const region = screen.getByRole("status");
    expect(region).toHaveTextContent("Loading repositories…");

    await reply(() => ({ repos: [], hasMore: false }));

    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("No repositories found.");
  });

  it("installation repositories: one region goes from loading to empty", async () => {
    const reply = heldFetch();
    render(<InstallationRepoPicker installation={installation} onPick={() => {}} />);
    const region = screen.getByRole("status");
    expect(region).toHaveTextContent("Loading repositories...");

    await reply(() => ({ repositories: [] }));

    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("No repositories found.");
  });

  it("installation repositories: the same region says that the branches load", async () => {
    const reply = heldFetch();
    render(<InstallationRepoPicker installation={installation} onPick={() => {}} />);
    const region = screen.getByRole("status");
    await reply(() => ({
      repositories: [{ id: "r1", nameWithOwner: "acme/app", defaultBranch: "main", private: true }],
    }));
    expect(region).toBeEmptyDOMElement();

    fireEvent.click(screen.getByRole("button", { name: /acme\/app/ }));

    await waitFor(() => expect(region).toHaveTextContent("Loading branches..."));
    expect(screen.getByRole("status")).toBe(region);
  });

  it("installations: one region goes from loading to empty", async () => {
    const reply = heldFetch();
    render(<InstallationPicker installUrl="https://example.com/install" onPick={() => {}} />);
    const region = screen.getByRole("status");
    expect(region).toHaveTextContent("Loading installations...");

    await reply(() => ({ installations: [] }));

    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent(
      "No GitHub App installations yet. Install the App, then return here."
    );
    // The action is next to the message, not part of it.
    expect(region).not.toContainElement(screen.getByRole("link", { name: /Install GitHub App/ }));
  });

  it("connected accounts: the region stays mounted after the load", async () => {
    const reply = heldFetch();
    render(<ConnectedAccountsCard githubEnabled />);
    const region = screen.getByRole("status");
    expect(region).toHaveTextContent("Loading connected accounts...");

    await reply(() => ({ accounts: [] }));

    expect(screen.getByRole("status")).toBe(region);
    expect(region).toBeEmptyDOMElement();
  });

  it("GitHub integration: the region stays mounted after the load", async () => {
    const reply = heldFetch();
    render(<GithubIntegrationCard githubAppSlug={null} />);
    const region = screen.getByRole("status");
    expect(region).toHaveTextContent("Loading GitHub integration...");

    await reply((url) =>
      url === "/api/user/github-token"
        ? { configured: false, masked: null }
        : { installations: [] }
    );

    expect(screen.getByRole("status")).toBe(region);
    expect(region).toBeEmptyDOMElement();
  });
});

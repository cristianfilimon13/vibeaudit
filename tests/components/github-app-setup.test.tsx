import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockToastError = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}));
// The other Settings cards load their own data over fetch; these tests are
// about the setup card next to them.
vi.mock("@/components/settings/github-integration-card", () => ({
  GithubIntegrationCard: () => <div data-testid="github-integration-card" />,
}));
vi.mock("@/components/settings/anthropic-key-card", () => ({
  AnthropicKeyCard: () => <div data-testid="anthropic-key-card" />,
}));
vi.mock("@/components/settings/notification-prefs-card", () => ({
  NotificationPrefsCard: () => <div data-testid="notification-prefs-card" />,
}));

import { AccountTabs } from "@/components/redesign/account/account-tabs";
import { GithubAppResult } from "@/components/settings/github-app-result";
import { GithubAppSetupCard } from "@/components/settings/github-app-setup-card";

const submitted: HTMLFormElement[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  submitted.length = 0;
  vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (
    this: HTMLFormElement
  ) {
    submitted.push(this);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.location.hash = "";
});

describe("Integrations tab", () => {
  it("shows the setup card when the instance can create a GitHub App", () => {
    window.location.hash = "#integrations";
    render(<AccountTabs canCreateGithubApp emailConfigured={false} />);
    expect(screen.getByText("Create the GitHub App")).toBeInTheDocument();
    expect(screen.getByTestId("github-integration-card")).toBeInTheDocument();
    expect(screen.getByTestId("anthropic-key-card")).toBeInTheDocument();
  });

  it("hides the setup card otherwise", () => {
    window.location.hash = "#integrations";
    render(<AccountTabs emailConfigured={false} />);
    expect(screen.getByTestId("github-integration-card")).toBeInTheDocument();
    expect(screen.getByTestId("anthropic-key-card")).toBeInTheDocument();
    expect(screen.queryByText("Create the GitHub App")).not.toBeInTheDocument();
  });
});

describe("GithubAppSetupCard", () => {
  it("posts the manifest to GitHub in a top-level form", async () => {
    const manifest = { name: "VibeAudit abc123", url: "http://localhost:3135" };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        action: "https://github.com/organizations/acme/settings/apps/new?state=s1",
        manifest,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<GithubAppSetupCard />);
    fireEvent.change(screen.getByLabelText("Organization (optional)"), {
      target: { value: " acme " },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create on GitHub/ }));

    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integrations/github/manifest",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ org: "acme" }) })
    );
    const form = submitted[0]!;
    expect(form.method).toBe("post");
    expect(form.action).toBe(
      "https://github.com/organizations/acme/settings/apps/new?state=s1"
    );
    const input = form.querySelector<HTMLInputElement>('input[name="manifest"]');
    expect(input?.type).toBe("hidden");
    expect(JSON.parse(input?.value ?? "null")).toEqual(manifest);
  });

  it("shows the server's error and stays on the page", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ error: "Validation failed" }),
      })
    );

    render(<GithubAppSetupCard />);
    fireEvent.click(screen.getByRole("button", { name: /Create on GitHub/ }));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("Validation failed"));
    expect(submitted).toHaveLength(0);
    expect(screen.getByRole("button", { name: /Create on GitHub/ })).toBeEnabled();
  });
});

describe("GithubAppResult", () => {
  it("shows the env block once, with the restart step", () => {
    render(
      <GithubAppResult
        outcome={{
          ok: true,
          app: {
            name: "VibeAudit abc123",
            slug: "vibeaudit-abc123",
            htmlUrl: "https://github.com/apps/vibeaudit-abc123",
          },
          envBlock: 'GITHUB_APP_ID="7"\nGITHUB_APP_SLUG="vibeaudit-abc123"',
        }}
      />
    );
    expect(screen.getByTestId("github-app-env-block")).toHaveTextContent(
      'GITHUB_APP_ID="7"'
    );
    expect(
      screen.getByText("docker compose -f docker-compose.prod.yml up -d")
    ).toBeInTheDocument();
  });

  it("explains a state mismatch and tells the admin to delete the stray App", () => {
    render(<GithubAppResult outcome={{ ok: false, reason: "STATE_MISMATCH" }} />);
    expect(
      screen.getByText("This setup did not start in this browser")
    ).toBeInTheDocument();
    expect(screen.getByText(/Developer settings → GitHub Apps/)).toBeInTheDocument();
    expect(screen.queryByTestId("github-app-env-block")).not.toBeInTheDocument();
  });
});

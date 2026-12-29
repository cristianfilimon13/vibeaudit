import { renderToString } from "react-dom/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/settings/connected-accounts-card", () => ({
  ConnectedAccountsCard: () => <div>Connected accounts mock</div>,
}));

vi.mock("@/components/settings/github-integration-card", () => ({
  GithubIntegrationCard: () => <div>GitHub integration mock</div>,
}));

vi.mock("@/components/settings/anthropic-key-card", () => ({
  AnthropicKeyCard: () => <div>Anthropic key mock</div>,
}));

import {
  AccountTabs,
  accountTabFromHash,
  replaceAccountTabHash,
} from "@/components/redesign/account/account-tabs";

const storedPrefs = {
  emailOnRunComplete: true,
  emailOnRunFailed: false,
  emailOnSourceDisconnected: true,
};

// The sections the fake Settings UI had. None of them has a backend.
const REMOVED_LABELS = [
  "Profile",
  "Security",
  "Defaults",
  "Danger zone",
  "Slack",
  "Linear",
  "GitLab",
  "Bitbucket",
  "Webhooks",
  "API & CLI",
  "VERIFIED",
  "SYSTEM",
];

// The notifications panel is always mounted, so every render loads the prefs.
// Waiting for its switches (hidden or not) keeps that load inside the test.
async function renderAccountTabs() {
  const view = render(<AccountTabs githubAppSlug="vibeaudit" emailConfigured />);
  await screen.findAllByRole("switch", { hidden: true });
  return view;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, json: async () => storedPrefs }))
  );
  window.history.replaceState(null, "", "/settings");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AccountTabs accessibility", () => {
  it("renders the account navigation as a Radix tablist", async () => {
    await renderAccountTabs();

    expect(screen.getByRole("tablist")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Account/i })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(screen.getByRole("tab", { name: /Integrations/i })).toHaveAttribute(
      "aria-selected",
      "false"
    );
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Account",
      "Integrations",
      "Notifications",
    ]);
  });

  it("hydrates a direct Integrations link from the server's Account tab", async () => {
    const tabs = <AccountTabs githubAppSlug="vibeaudit" emailConfigured />;
    const container = document.createElement("div");
    container.innerHTML = renderToString(tabs);
    document.body.appendChild(container);
    window.history.replaceState(null, "", "/settings#integrations");
    const onRecoverableError = vi.fn();
    render(tabs, { container, hydrate: true, onRecoverableError });
    await screen.findByText("GitHub integration mock");
    await screen.findAllByRole("switch", { hidden: true });
    expect(onRecoverableError).not.toHaveBeenCalled();
  });

  it("selects the matching tab from the initial hash", async () => {
    window.history.replaceState(null, "", "/settings#integrations");

    await renderAccountTabs();

    expect(screen.getByRole("tab", { name: /Integrations/i })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(screen.getByText("GitHub integration mock")).toBeInTheDocument();
    expect(screen.getByText("Anthropic key mock")).toBeInTheDocument();
  });

  it("parses valid and unknown hashes for initial tab selection", () => {
    expect(accountTabFromHash("#integrations")).toBe("integrations");
    expect(accountTabFromHash("#notifications")).toBe("notifications");
    expect(accountTabFromHash("#api-cli")).toBe("account");
    expect(accountTabFromHash("#unknown")).toBe("account");
    expect(accountTabFromHash("#billing")).toBe("account");
    expect(accountTabFromHash("")).toBe("account");
  });

  it("shows none of the removed fake sections in any tab", async () => {
    await renderAccountTabs();

    for (const name of ["Account", "Integrations", "Notifications"]) {
      fireEvent.mouseDown(screen.getByRole("tab", { name }));
      expect(screen.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
      for (const label of REMOVED_LABELS) {
        expect(document.body, `${name}: ${label}`).not.toHaveTextContent(label);
      }
      expect(screen.queryByText(/Delete account/i)).not.toBeInTheDocument();
    }
  });

  it.each(["#unknown", "#api-cli"])(
    "falls back to the account tab when the hash is %s",
    async (hash) => {
      window.history.replaceState(null, "", `/settings${hash}`);

      await renderAccountTabs();

      expect(screen.getByRole("tab", { name: /Account/i })).toHaveAttribute(
        "aria-selected",
        "true"
      );
      expect(screen.getByText("Connected accounts mock")).toBeInTheDocument();
    }
  );

  it("updates the URL hash only for known tabs", () => {
    replaceAccountTabHash("notifications");

    expect(window.location.hash).toBe("#notifications");

    replaceAccountTabHash("unknown");
    expect(window.location.hash).toBe("#notifications");

    replaceAccountTabHash("api-cli");
    expect(window.location.hash).toBe("#notifications");
  });

  it("gives the notification switches programmatic names from the stored prefs", async () => {
    window.history.replaceState(null, "", "/settings#notifications");

    await renderAccountTabs();

    expect(screen.getByRole("switch", { name: "Audit run complete" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.getByRole("switch", { name: "Audit run failed" })).toHaveAttribute(
      "aria-checked",
      "false"
    );
    expect(
      screen.getByRole("switch", { name: "GitHub source disconnected" })
    ).toHaveAttribute("aria-checked", "true");
  });
});

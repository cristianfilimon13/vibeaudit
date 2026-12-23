import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockToastSuccess = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}));

// The other tabs load their own data over fetch; these tests are about the
// real notifications card surviving a tab switch.
vi.mock("@/components/settings/connected-accounts-card", () => ({
  ConnectedAccountsCard: () => <div>Connected accounts mock</div>,
}));
vi.mock("@/components/settings/github-integration-card", () => ({
  GithubIntegrationCard: () => <div>GitHub integration mock</div>,
}));
vi.mock("@/components/settings/anthropic-key-card", () => ({
  AnthropicKeyCard: () => <div>Anthropic key mock</div>,
}));
// The email setup card refreshes the page after a save.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { AccountTabs } from "@/components/redesign/account/account-tabs";
import type { EmailSetup } from "@/lib/notifications/email-setup";

const ENDPOINT = "/api/user/notification-prefs";

const storedPrefs = {
  emailOnRunComplete: true,
  emailOnRunFailed: true,
  emailOnSourceDisconnected: true,
};

type FakeResponse = { ok: boolean; status: number; json: () => Promise<unknown> };

function response(body: unknown): FakeResponse {
  return { ok: true, status: 200, json: async () => body };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let fetchMock: ReturnType<typeof vi.fn>;

function callsWith(method: "GET" | "PATCH") {
  return fetchMock.mock.calls.filter(([url, init]) => {
    if (url !== ENDPOINT) return false;
    return ((init as RequestInit | undefined)?.method ?? "GET") === method;
  });
}

function notificationsPanel(): HTMLElement {
  const panel = document.getElementById("notifications")?.closest<HTMLElement>(
    '[role="tabpanel"]'
  );
  if (!panel) throw new Error("Notifications panel not rendered");
  return panel;
}

function selectTab(name: string) {
  // Radix activates a tab on mousedown, not on click.
  fireEvent.mouseDown(screen.getByRole("tab", { name }));
  expect(screen.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
}

/** Opens /settings#notifications and starts a PATCH that does not answer yet. */
async function startDelayedSave() {
  window.history.replaceState(null, "", "/settings#notifications");
  fetchMock.mockResolvedValueOnce(response(storedPrefs));
  render(<AccountTabs githubAppSlug={null} emailConfigured={false} />);
  await screen.findByRole("switch", { name: "Audit run failed" });

  const patch = deferred<FakeResponse>();
  fetchMock.mockReturnValueOnce(patch.promise);
  fireEvent.click(screen.getByRole("switch", { name: "Audit run failed" }));
  expect(callsWith("PATCH")).toHaveLength(1);
  return patch;
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/settings");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Settings — notifications tab", () => {
  it("keeps the panel mounted but hidden while another tab is active", async () => {
    fetchMock.mockResolvedValueOnce(response(storedPrefs));
    render(<AccountTabs githubAppSlug={null} emailConfigured={false} />);
    await screen.findAllByRole("switch", { hidden: true });

    expect(screen.getByRole("tab", { name: "Account" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(notificationsPanel()).toHaveAttribute("hidden");
    // Out of the accessibility tree: no switch is reachable by role.
    expect(screen.queryAllByRole("switch")).toHaveLength(0);

    selectTab("Notifications");

    expect(notificationsPanel()).not.toHaveAttribute("hidden");
    expect(screen.getAllByRole("switch")).toHaveLength(3);
    expect(
      screen.getByText("Email is off on this instance. Your choices still save.")
    ).toBeInTheDocument();
    expect(callsWith("GET")).toHaveLength(1);
  });

  it("keeps the save guard across a tab switch and shows the confirmed value", async () => {
    const patch = await startDelayedSave();

    selectTab("Integrations");
    expect(notificationsPanel()).toHaveAttribute("hidden");
    expect(screen.getByText("GitHub integration mock")).toBeInTheDocument();

    selectTab("Notifications");
    expect(notificationsPanel()).not.toHaveAttribute("hidden");
    const switches = screen.getAllByRole("switch");
    expect(switches).toHaveLength(3);
    for (const toggle of switches) expect(toggle).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Audit run failed" })).toHaveAttribute(
      "aria-checked",
      "false"
    );

    fireEvent.click(screen.getByRole("switch", { name: "Audit run complete" }));
    fireEvent.keyDown(screen.getByRole("switch", { name: "Audit run complete" }), {
      key: "Enter",
    });
    expect(callsWith("PATCH")).toHaveLength(1);
    // The card was not mounted again: one GET for the whole flow.
    expect(callsWith("GET")).toHaveLength(1);

    await act(async () => {
      patch.resolve(response({ ...storedPrefs, emailOnRunFailed: false }));
    });

    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "Audit run failed" })).toBeEnabled();
    });
    expect(screen.getByRole("switch", { name: "Audit run failed" })).toHaveAttribute(
      "aria-checked",
      "false"
    );
    expect(screen.getByRole("switch", { name: "Audit run complete" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
    expect(callsWith("PATCH")).toHaveLength(1);
  });

  it("processes a response that lands while another tab is active", async () => {
    const patch = await startDelayedSave();

    selectTab("Integrations");
    await act(async () => {
      patch.resolve(response({ ...storedPrefs, emailOnRunFailed: false }));
    });
    expect(mockToastSuccess).toHaveBeenCalledWith("Notification settings saved");

    selectTab("Notifications");

    const failed = screen.getByRole("switch", { name: "Audit run failed" });
    expect(failed).toBeEnabled();
    expect(failed).toHaveAttribute("aria-checked", "false");
    expect(callsWith("GET")).toHaveLength(1);
    expect(callsWith("PATCH")).toHaveLength(1);
  });
});

// The super-admin turns email on from the email setup card in Integrations,
// and the note on Notifications leads there.
describe("Settings — email setup", () => {
  const emailSetup: EmailSetup = {
    source: null,
    maskedKey: null,
    sender: "VibeAudit <notifications@example.com>",
    senderIsPlaceholder: true,
    envKeySet: false,
    savedKeyUnreadable: false,
  };

  it("takes the super-admin from the Notifications note to the email setup card", async () => {
    window.history.replaceState(null, "", "/settings#notifications");
    fetchMock.mockResolvedValueOnce(response(storedPrefs));
    render(
      <AccountTabs githubAppSlug={null} emailConfigured={false} emailSetup={emailSetup} />
    );
    await screen.findByRole("switch", { name: "Audit run failed" });

    fireEvent.click(screen.getByRole("button", { name: "Set up email in Integrations" }));

    expect(screen.getByRole("tab", { name: "Integrations" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(window.location.hash).toBe("#integrations");
    await waitFor(() => {
      expect(document.activeElement).toBe(document.getElementById("email-setup"));
    });
  });

  it("shows the email setup card in Integrations to the super-admin", () => {
    window.history.replaceState(null, "", "/settings#integrations");
    fetchMock.mockResolvedValue(response(storedPrefs));
    render(
      <AccountTabs githubAppSlug={null} emailConfigured={false} emailSetup={emailSetup} />
    );

    expect(document.getElementById("email-setup")).not.toBeNull();
  });

  // The Integrations panel unmounts on a tab switch. A save still on its way
  // must keep Remove locked when the super-admin comes back: a DELETE that
  // lands first would be undone by the late PUT.
  it("keeps the email request guard across a tab switch", async () => {
    const savedSetup: EmailSetup = {
      ...emailSetup,
      source: "settings",
      maskedKey: "re_...efgh",
      sender: "VibeAudit <audits@mail.acme.dev>",
      senderIsPlaceholder: false,
    };
    window.history.replaceState(null, "", "/settings#integrations");
    fetchMock.mockResolvedValue(response(storedPrefs));
    render(<AccountTabs githubAppSlug={null} emailConfigured emailSetup={savedSetup} />);

    const save = deferred<FakeResponse>();
    fetchMock.mockReturnValueOnce(save.promise);
    fireEvent.change(screen.getByLabelText("Sender"), {
      target: { value: "Audits <audits@acme.dev>" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    selectTab("Account");
    selectTab("Integrations");
    expect(screen.getByRole("button", { name: "Remove saved key" })).toBeDisabled();

    await act(async () => save.resolve(response(savedSetup)));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Remove saved key" })).toBeEnabled()
    );
  });

  it("shows no email setup card and no setup link to anyone else", async () => {
    window.history.replaceState(null, "", "/settings#integrations");
    fetchMock.mockResolvedValue(response(storedPrefs));
    render(<AccountTabs githubAppSlug={null} emailConfigured={false} emailSetup={null} />);

    expect(document.getElementById("email-setup")).toBeNull();
    selectTab("Notifications");
    await screen.findByRole("switch", { name: "Audit run failed" });
    expect(
      screen.queryByRole("button", { name: "Set up email in Integrations" })
    ).not.toBeInTheDocument();
  });
});

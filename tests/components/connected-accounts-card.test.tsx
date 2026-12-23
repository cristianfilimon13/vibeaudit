import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSignIn = vi.hoisted(() => vi.fn());
const mockSignOut = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
  signOut: (...args: unknown[]) => mockSignOut(...args),
}));

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}));

import { ConnectedAccountsCard } from "@/components/settings/connected-accounts-card";

type Account = {
  provider: "credentials" | "github";
  connected: boolean;
  canDisconnect: boolean;
};

const allAccounts: Account[] = [
  {
    provider: "credentials",
    connected: true,
    canDisconnect: false,
  },
  {
    provider: "github",
    connected: false,
    canDisconnect: false,
  },
];

const bothConnected: Account[] = [
  {
    provider: "credentials",
    connected: true,
    canDisconnect: true,
  },
  {
    provider: "github",
    connected: true,
    canDisconnect: true,
  },
];

function response(body: unknown, ok = true, status = ok ? 200 : 400) {
  return {
    ok,
    status,
    json: async () => body,
  };
}

function mockAccountsFetch(accounts: Account[]) {
  global.fetch = vi.fn().mockResolvedValue(response({ accounts }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSignOut.mockResolvedValue(undefined);
  mockAccountsFetch(allAccounts);
});

describe("ConnectedAccountsCard", () => {
  it("renders the credentials and GitHub rows with their connected state, without a last-sign-in line", async () => {
    render(<ConnectedAccountsCard githubEnabled />);

    expect(await screen.findByText("Credentials")).toBeInTheDocument();
    expect(screen.getByText("GitHub")).toBeInTheDocument();
    expect(screen.getByText("CONNECTED")).toBeInTheDocument();
    expect(screen.getByText("NOT CONNECTED")).toBeInTheDocument();
    expect(screen.queryByText(/Last signed in/)).not.toBeInTheDocument();
  });

  it("shows loading and then an error state when the fetch fails", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("Network down"));

    render(<ConnectedAccountsCard githubEnabled />);

    expect(screen.getByText("Loading connected accounts...")).toBeInTheDocument();
    expect(await screen.findByText("Network down")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("disables last-provider disconnect and shows why under the row", async () => {
    mockAccountsFetch([
      {
        provider: "credentials",
        connected: true,
        canDisconnect: false,
      },
      {
        provider: "github",
        connected: false,
        canDisconnect: false,
      },
    ]);

    render(<ConnectedAccountsCard githubEnabled />);

    const button = await screen.findByRole("button", {
      name: "Disconnect Credentials",
    });
    expect(button).toBeDisabled();
    // A disabled button takes no hover or focus, so the reason is text on the
    // page and the button's description, not a tooltip.
    expect(
      screen.getByText("Keep at least one sign-in method connected.")
    ).toBeVisible();
    expect(button).toHaveAccessibleDescription(
      "Keep at least one sign-in method connected."
    );
  });

  it("starts the standard GitHub sign-in flow for missing GitHub accounts", async () => {
    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Connect GitHub" }));

    expect(mockSignIn).toHaveBeenCalledWith("github", {
      callbackUrl: window.location.href,
    });
  });

  it("opens confirmation before disconnecting an account", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(response({ accounts: bothConnected }))
      .mockResolvedValueOnce(response({ disconnected: true }))
      .mockResolvedValueOnce(response({ accounts: allAccounts }));

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Disconnect GitHub?")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/auth/connected-accounts/github",
        { method: "DELETE" }
      );
    });
    expect(mockToastSuccess).toHaveBeenCalledWith("GitHub disconnected");
  });

  // The disconnect closed every session of the user, this one included: the
  // card signs out at once instead of leaving a session that closes later.
  it("signs out to the login page after a successful disconnect", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(response({ accounts: bothConnected }))
      .mockResolvedValueOnce(response({ disconnected: true }));

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));

    await waitFor(() => expect(mockSignOut).toHaveBeenCalledTimes(1));
    expect(mockSignOut).toHaveBeenCalledWith({ redirectTo: "/auth/login" });
    // No reload of the list: the page is leaving.
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  // The disconnect itself worked, so the list must show it, and the user
  // must learn that this browser is still signed in.
  it("says the sign-out failed and reloads the list when signing out rejects", async () => {
    mockSignOut.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(response({ accounts: bothConnected }))
      .mockResolvedValueOnce(response({ disconnected: true }))
      .mockResolvedValueOnce(response({ accounts: allAccounts }));

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(
        "GitHub is disconnected, but this browser could not sign out. Use Sign out to end the session."
      )
    );
    expect(await screen.findByText("NOT CONNECTED")).toBeInTheDocument();
    expect(global.fetch).toHaveBeenNthCalledWith(3, "/api/auth/connected-accounts");
  });

  it.each([
    ["a 409", 409],
    ["the last_provider 400", 400],
  ])("does not sign out after %s", async (_label, status) => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(response({ accounts: bothConnected }))
      .mockResolvedValueOnce(response({ error: "last_provider" }, false, status));

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(
        "Keep at least one working sign-in method connected."
      )
    );
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it("says the disconnect signs you out on all devices and names how to sign in again (GitHub goes)", async () => {
    mockAccountsFetch(bothConnected);

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = await screen.findByRole("alertdialog");

    expect(dialog).toHaveTextContent(
      "Disconnecting signs you out on all your devices, this one included. Sign in again with your email and password."
    );
  });

  it("says the disconnect signs you out on all devices and names how to sign in again (the password goes)", async () => {
    mockAccountsFetch(bothConnected);

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Credentials" }));
    const dialog = await screen.findByRole("alertdialog");

    expect(dialog).toHaveTextContent(
      "Disconnecting signs you out on all your devices, this one included. Sign in again with GitHub."
    );
  });

  it("hides the unlinked GitHub row when GitHub sign-in is off", async () => {
    render(<ConnectedAccountsCard githubEnabled={false} />);

    expect(await screen.findByText("Credentials")).toBeInTheDocument();
    expect(screen.queryByText("GitHub")).not.toBeInTheDocument();
    expect(screen.queryByText("NOT CONNECTED")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Connect GitHub" })
    ).not.toBeInTheDocument();
  });

  it("keeps a linked GitHub row without Connect when GitHub sign-in is off", async () => {
    mockAccountsFetch([
      { provider: "credentials", connected: true, canDisconnect: false },
      { provider: "github", connected: true, canDisconnect: true },
    ]);

    render(<ConnectedAccountsCard githubEnabled={false} />);

    expect(await screen.findByText("GitHub")).toBeInTheDocument();
    expect(screen.getAllByText("CONNECTED")).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: /^Connect / })
    ).not.toBeInTheDocument();
    const github = screen.getByRole("button", { name: "Disconnect GitHub" });
    expect(github).toBeEnabled();
    expect(github).not.toHaveAccessibleDescription();
    expect(
      screen.getByRole("button", { name: "Disconnect Credentials" })
    ).toBeDisabled();
    expect(screen.queryByText(/Last signed in/)).not.toBeInTheDocument();
  });

  it("says GitHub sign-in is off when it blocks disconnecting the password, and marks the GitHub row", async () => {
    mockAccountsFetch([
      { provider: "credentials", connected: true, canDisconnect: false },
      { provider: "github", connected: true, canDisconnect: true },
    ]);

    render(<ConnectedAccountsCard githubEnabled={false} />);

    const button = await screen.findByRole("button", { name: "Disconnect Credentials" });
    const reason = "GitHub sign-in is off on this instance. Keep this method connected.";
    expect(screen.getByText(reason)).toBeVisible();
    expect(button).toHaveAccessibleDescription(reason);
    expect(screen.getByText("GitHub sign-in is off on this instance.")).toBeInTheDocument();
  });

  it("says the password needs a verified email when that blocks disconnecting GitHub", async () => {
    mockAccountsFetch([
      { provider: "credentials", connected: true, canDisconnect: true },
      { provider: "github", connected: true, canDisconnect: false },
    ]);

    render(<ConnectedAccountsCard githubEnabled />);

    const button = await screen.findByRole("button", { name: "Disconnect GitHub" });
    expect(button).toBeDisabled();
    const reason =
      "Password sign-in needs a verified email. Keep this method connected. To verify the email, run npm run user:set-password -- --email <your email>. It sets a new password and marks the email verified.";
    expect(screen.getByText(reason)).toBeVisible();
    expect(button).toHaveAccessibleDescription(reason);
    expect(screen.queryByText("GitHub sign-in is off on this instance.")).not.toBeInTheDocument();
  });

  it("asks for a working sign-in method when the server refuses the last one", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(response({ accounts: bothConnected }))
      .mockResolvedValueOnce(response({ error: "last_provider" }, false));

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(
        "Keep at least one working sign-in method connected."
      )
    );
  });

  it("warns that GitHub cannot be reconnected while GitHub sign-in is off", async () => {
    mockAccountsFetch([
      { provider: "credentials", connected: true, canDisconnect: false },
      { provider: "github", connected: true, canDisconnect: true },
    ]);

    render(<ConnectedAccountsCard githubEnabled={false} />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = await screen.findByRole("alertdialog");

    expect(
      within(dialog).getByText(/GitHub sign-in is off on this instance, so you can't reconnect GitHub after this\./)
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/You can reconnect/)).not.toBeInTheDocument();
  });

  it("says a method can be reconnected later while its sign-in works", async () => {
    mockAccountsFetch(bothConnected);

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = await screen.findByRole("alertdialog");

    expect(
      within(dialog).getByText(/You can reconnect this sign-in method later\./)
    ).toBeInTheDocument();
  });

  // Every audit of a GitHub App project checks the owner's GitHub access first,
  // so without a linked account those audits cannot start.
  it("says GitHub App audits stop until GitHub is connected again (sign-in on)", async () => {
    mockAccountsFetch([
      { provider: "credentials", connected: true, canDisconnect: true },
      { provider: "github", connected: true, canDisconnect: true },
    ]);

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = await screen.findByRole("alertdialog");

    expect(
      within(dialog).getByText(
        /Your GitHub App installations stay connected, but audits on GitHub App projects stop until you connect GitHub again\./
      )
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByText(/Active GitHub App installations stay connected\./)
    ).not.toBeInTheDocument();
  });

  // With sign-in off the dialog already says GitHub can't be reconnected, so it
  // must not promise audits back "until you connect GitHub again": it names
  // the way that works, a personal access token.
  it("gives no reconnect promise for GitHub App audits when sign-in is off", async () => {
    mockAccountsFetch([
      { provider: "credentials", connected: true, canDisconnect: true },
      { provider: "github", connected: true, canDisconnect: true },
    ]);

    render(<ConnectedAccountsCard githubEnabled={false} />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = await screen.findByRole("alertdialog");

    expect(dialog).toHaveTextContent(
      "Audits on GitHub App projects need a connected GitHub account. To audit those repos, change the project's source to a personal access token."
    );
    expect(dialog).not.toHaveTextContent(/connect GitHub again/);
    expect(dialog).not.toHaveTextContent(/Active GitHub App installations stay connected/);
  });

  it("does not say GitHub App audits stop when the password goes", async () => {
    mockAccountsFetch(bothConnected);

    render(<ConnectedAccountsCard githubEnabled />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Credentials" }));
    const dialog = await screen.findByRole("alertdialog");

    expect(within(dialog).getByText("Disconnect Credentials?")).toBeInTheDocument();
    expect(within(dialog).queryByText(/audits on GitHub App projects stop/)).not.toBeInTheDocument();
  });
});

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockToastError = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
const mockSignIn = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}));

vi.mock("next-auth/react", () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
}));

import { GithubIntegrationCard } from "@/components/settings/github-integration-card";

const installHref =
  "https://github.com/apps/example-app/installations/new?state=%2F";

function response(body: unknown, ok = true) {
  return {
    ok,
    json: async () => body,
  };
}

function mockIntegrationFetch({
  token,
  installations,
  savedToken,
  githubAccount,
  skippedOwnedByOther,
}: {
  token: unknown;
  installations: unknown[];
  savedToken?: unknown;
  githubAccount?: "linked" | "not_linked" | "reauth_required";
  skippedOwnedByOther?: number;
}) {
  global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/user/github-token" && init?.method === "DELETE") {
      return Promise.resolve(response({ configured: false, masked: null }));
    }
    if (url === "/api/user/github-token" && init?.method === "PUT") {
      return Promise.resolve(response(savedToken ?? {}, savedToken !== undefined));
    }
    if (url === "/api/user/github-token") {
      return Promise.resolve(response(token));
    }
    if (url === "/api/integrations/github/installations") {
      return Promise.resolve(
        response({ installations, githubAccount, skippedOwnedByOther })
      );
    }
    return Promise.resolve(response({}, false));
  });
}

const appInstallation = {
  id: "inst-row-1",
  installationId: "123456",
  accountLogin: "octo-org",
  accountType: "Organization",
  repositories: [{ id: "1" }, { id: "2" }],
  repositoriesSyncedAt: "2026-05-22T00:00:00.000Z",
  createdAt: "2026-05-22T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  global.confirm = vi.fn(() => true);
});

describe("GithubIntegrationCard", () => {
  it("renders the empty state and reveals the advanced PAT form", async () => {
    mockIntegrationFetch({
      token: { configured: false, masked: null },
      installations: [],
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(
      await screen.findByText("Connect GitHub to audit your repos")
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Install GitHub App/i })).toHaveAttribute(
      "href",
      installHref
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Or use a personal access token (advanced)",
      })
    );

    expect(screen.getByLabelText("Personal access token")).toBeInTheDocument();
  });

  it("renders the App-only state with manage links", async () => {
    mockIntegrationFetch({
      token: { configured: false, masked: null },
      installations: [appInstallation],
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText("Connected as @octo-org")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Manage on GitHub/i })).toHaveAttribute(
      "href",
      "https://github.com/settings/installations/123456"
    );
    expect(
      screen.getByRole("link", { name: /Add another installation/i })
    ).toHaveAttribute("href", installHref);
  });

  it("renders the PAT-only state and preserves token removal", async () => {
    mockIntegrationFetch({
      token: {
        configured: true,
        masked: "ghp_...1234",
        login: "octocat",
        scopes: ["repo"],
      },
      installations: [],
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText("Connected as @octocat")).toBeInTheDocument();
    expect(screen.getByText("ghp_...1234")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Upgrade to GitHub App/i })
    ).toHaveAttribute("href", installHref);

    fireEvent.click(screen.getByRole("button", { name: /Remove token/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith("/api/user/github-token", {
        method: "DELETE",
      });
    });
    expect(mockToastSuccess).toHaveBeenCalledWith("Token removed");
  });

  it("renders the mixed state with App first and PAT marked advanced", async () => {
    mockIntegrationFetch({
      token: {
        configured: true,
        masked: "github_pat_...beef",
        login: "octocat",
      },
      installations: [appInstallation],
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText("Connected as @octo-org")).toBeInTheDocument();
    expect(screen.getByText("Personal access token")).toBeInTheDocument();
    expect(screen.getByText("Advanced")).toBeInTheDocument();
    expect(screen.getByText("github_pat_...beef")).toBeInTheDocument();
  });

  it("sends the current location as the install state", async () => {
    window.history.replaceState(null, "", "/settings?tab=1#integrations");
    try {
      mockIntegrationFetch({
        token: { configured: false, masked: null },
        installations: [],
      });

      render(<GithubIntegrationCard githubAppSlug="example-app" />);

      expect(
        await screen.findByRole("link", { name: /Install GitHub App/i })
      ).toHaveAttribute(
        "href",
        "https://github.com/apps/example-app/installations/new?state=%2Fsettings%3Ftab%3D1%23integrations"
      );
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });
});

const APP_OFF_NOTE =
  "GitHub App is off on this instance. These installations come from an earlier setup. New projects can't use them.";

const savedPat = {
  configured: true,
  masked: "ghp_...1234",
  login: "octocat",
  scopes: ["repo"],
};

const noPat = { configured: false, masked: null };

describe("GithubIntegrationCard without a GitHub App (slug null)", () => {
  it.each([
    { state: "no PAT, no installations", token: noPat, installations: [] },
    { state: "PAT, no installations", token: savedPat, installations: [] },
    {
      state: "no PAT, one installation",
      token: noPat,
      installations: [appInstallation],
    },
    {
      state: "PAT, one installation",
      token: savedPat,
      installations: [appInstallation],
    },
  ])("renders no dead link: $state", async ({ token, installations }) => {
    mockIntegrationFetch({ token, installations });

    const { container } = render(<GithubIntegrationCard githubAppSlug={null} />);

    await waitFor(() => {
      expect(
        screen.queryByText("Loading GitHub integration...")
      ).not.toBeInTheDocument();
    });
    expect(container.querySelectorAll('a[href="#"]')).toHaveLength(0);
    expect(screen.queryByText(/Install GitHub App/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Upgrade to GitHub App/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Add another installation/i)).not.toBeInTheDocument();
  });

  it("shows the PAT form directly when there is no PAT and no installation", async () => {
    mockIntegrationFetch({ token: noPat, installations: [] });

    render(<GithubIntegrationCard githubAppSlug={null} />);

    expect(await screen.findByLabelText("Personal access token")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /personal access token \(advanced\)/i })
    ).not.toBeInTheDocument();
    expect(screen.queryByText(APP_OFF_NOTE)).not.toBeInTheDocument();
  });

  it("saves a PAT from the form shown without the App", async () => {
    mockIntegrationFetch({
      token: noPat,
      installations: [],
      savedToken: savedPat,
    });

    render(<GithubIntegrationCard githubAppSlug={null} />);

    fireEvent.change(await screen.findByLabelText("Personal access token"), {
      target: { value: "ghp_test" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save token/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith("/api/user/github-token", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "ghp_test" }),
      });
    });
    expect(await screen.findByText("Connected as @octocat")).toBeInTheDocument();
    expect(screen.queryByText(/Upgrade to GitHub App/i)).not.toBeInTheDocument();
  });

  it("shows the PAT controls without the upgrade link when a PAT is saved", async () => {
    mockIntegrationFetch({ token: savedPat, installations: [] });

    render(<GithubIntegrationCard githubAppSlug={null} />);

    expect(await screen.findByText("Connected as @octocat")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Test connection/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Remove token/i })).toBeInTheDocument();
    expect(screen.queryByText(APP_OFF_NOTE)).not.toBeInTheDocument();
  });

  it("lists earlier installations as App off and shows the PAT form", async () => {
    mockIntegrationFetch({ token: noPat, installations: [appInstallation] });

    render(<GithubIntegrationCard githubAppSlug={null} />);

    expect(await screen.findByText(APP_OFF_NOTE)).toBeInTheDocument();
    expect(screen.getByText("@octo-org")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Manage on GitHub/i })).toHaveAttribute(
      "href",
      "https://github.com/settings/installations/123456"
    );
    expect(screen.getByLabelText("Personal access token")).toBeInTheDocument();
    expect(screen.queryByText(/Connected as @/)).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        "GitHub App installations are ready for project source selection."
      )
    ).not.toBeInTheDocument();
  });

  it("lists earlier installations as App off next to the PAT controls", async () => {
    mockIntegrationFetch({ token: savedPat, installations: [appInstallation] });

    render(<GithubIntegrationCard githubAppSlug={null} />);

    expect(await screen.findByText(APP_OFF_NOTE)).toBeInTheDocument();
    expect(screen.getByText("@octo-org")).toBeInTheDocument();
    expect(screen.getByText("ghp_...1234")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Remove token/i })).toBeInTheDocument();
    expect(screen.queryByText("Connected as @octo-org")).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        "GitHub App installations are ready for project source selection."
      )
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Advanced")).not.toBeInTheDocument();
  });
});

// A11y H-02: a load failure is announced, not only painted red.
describe("GithubIntegrationCard load failure", () => {
  it("announces the error as an alert", async () => {
    global.fetch = vi.fn(() => Promise.resolve(response({}, false)));

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Failed to load GitHub integration"
    );
  });
});

// A11y M-09: the badge text keeps 4.5:1 on the dark card too (green-700 is
// 3.57:1 and amber-700 is 2.40:1 there).
describe("GithubIntegrationCard token badge contrast", () => {
  it("lightens the connected badge in the dark theme", async () => {
    mockIntegrationFetch({ token: savedPat, installations: [] });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText("Connected as @octocat")).toHaveClass(
      "text-green-700",
      "dark:text-green-400"
    );
  });

  it("lightens the not-verified badge in the dark theme", async () => {
    mockIntegrationFetch({
      token: { configured: true, masked: "ghp_...1234", error: "Token expired" },
      installations: [],
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText("Token expired")).toHaveClass(
      "text-amber-700",
      "dark:text-amber-300"
    );
  });
});

// Over the per-minute check limit, the token route answers from the stored
// state: the token is saved, but there is no login to show.
describe("GithubIntegrationCard PAT saved, not checked right now", () => {
  const NOT_CHECKED_NOTE =
    "Not checked with GitHub right now: too many checks in the last minute. Refresh in a minute.";
  const notCheckedPat = { configured: true, masked: "ghp_...1234", checked: false };

  it("shows the token as saved, with no error, in the PAT-only state", async () => {
    mockIntegrationFetch({ token: notCheckedPat, installations: [] });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText(NOT_CHECKED_NOTE)).toBeInTheDocument();
    expect(screen.getByText("Saved")).toHaveClass("text-muted-foreground");
    expect(screen.getByText("ghp_...1234")).toBeInTheDocument();
    expect(screen.queryByText("Not verified")).not.toBeInTheDocument();
    expect(screen.queryByText(/Connected as @/)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Test connection/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Remove token/i })).toBeInTheDocument();
  });

  it("shows the same state in the PAT box next to installations", async () => {
    mockIntegrationFetch({ token: notCheckedPat, installations: [appInstallation] });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText(NOT_CHECKED_NOTE)).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(screen.queryByText("Not verified")).not.toBeInTheDocument();
  });

  it("a Test connection over the limit shows the state, not an error", async () => {
    let tokenReads = 0;
    global.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url === "/api/user/github-token") {
        tokenReads += 1;
        return Promise.resolve(response(tokenReads === 1 ? savedPat : notCheckedPat));
      }
      if (url === "/api/integrations/github/installations") {
        return Promise.resolve(response({ installations: [] }));
      }
      return Promise.resolve(response({}, false));
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText("Connected as @octocat")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Test connection/i }));

    expect(await screen.findByText(NOT_CHECKED_NOTE)).toBeInTheDocument();
    expect(mockToastError).not.toHaveBeenCalled();
    expect(screen.queryByText("Connected as @octocat")).not.toBeInTheDocument();
  });

  it("shows no note when the token was checked", async () => {
    mockIntegrationFetch({ token: { ...savedPat, checked: true }, installations: [] });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText("Connected as @octocat")).toBeInTheDocument();
    expect(screen.queryByText(NOT_CHECKED_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
  });
});

const APP_OFF_NOTICE_TITLE = "The GitHub App is off on this instance.";
const APP_OFF_NOTICE_DETAIL =
  "VibeAudit can't link an installation or check your GitHub account without it. Ask your admin to turn it back on, or use a personal access token.";

function noticeWith(text: string) {
  return screen
    .queryAllByRole("status")
    .find((region) => region.textContent?.includes(text));
}

// The install callback refuses by sending the user back to Settings with
// `?github=<code>`. The card says what happened and, where a GitHub sign-in
// fixes it, offers that sign-in.
describe("GithubIntegrationCard callback notice", () => {
  it.each([
    {
      code: "installation_owned" as const,
      title: "This GitHub App installation belongs to another user of this instance.",
      detail:
        "An installation serves only the user who connected it. To audit its repos, use a personal access token.",
      action: null,
    },
    {
      code: "installation_not_visible" as const,
      title: "Your GitHub account can't see this installation.",
      detail:
        "VibeAudit links an installation only after GitHub confirms your account can see it. Install the App from the GitHub account you connected here.",
      action: null,
    },
    {
      code: "github_not_linked" as const,
      title: "Connect your GitHub account to link the installation.",
      detail:
        "VibeAudit links an installation only after GitHub confirms your account can see it. Connect GitHub, then try again.",
      action: "Connect GitHub",
    },
    {
      code: "github_reauth_required" as const,
      title: "Your GitHub sign-in expired.",
      detail: "Reconnect GitHub, then try again.",
      action: "Reconnect GitHub",
    },
    {
      code: "github_unavailable" as const,
      title: "Couldn't reach GitHub to check the installation.",
      detail: "Nothing was linked. Try again in a moment.",
      action: null,
    },
  ])("says what happened for $code", async ({ code, title, detail, action }) => {
    mockIntegrationFetch({
      token: noPat,
      installations: [],
      githubAccount: "linked",
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" githubNotice={code} />);

    // The notice comes from the URL, so it does not wait for the load.
    const notice = noticeWith(title);
    expect(notice).toBeDefined();
    expect(notice).toHaveTextContent(detail);
    await screen.findByText("Connect GitHub to audit your repos");
    expect(noticeWith(title)).toBe(notice);

    const signInButtons = screen.queryAllByRole("button", {
      name: /^(Connect|Reconnect) GitHub$/,
    });
    if (action) {
      expect(signInButtons).toHaveLength(1);
      expect(signInButtons[0]).toHaveTextContent(action);
      // The action sits next to the message, not inside the announced region.
      expect(notice).not.toContainElement(signInButtons[0]!);
    } else {
      expect(signInButtons).toHaveLength(0);
    }
  });

  it("shows no notice without a code", async () => {
    mockIntegrationFetch({ token: noPat, installations: [], githubAccount: "linked" });

    render(<GithubIntegrationCard githubAppSlug="example-app" githubNotice={null} />);

    await screen.findByText("Connect GitHub to audit your repos");
    const regions = screen.getAllByRole("status");
    expect(regions).toHaveLength(1);
    expect(regions[0]).toBeEmptyDOMElement();
  });

  it("returns to Settings without the old code after the GitHub sign-in", async () => {
    window.history.replaceState(
      null,
      "",
      "/settings?github=github_reauth_required#integrations"
    );
    try {
      mockIntegrationFetch({ token: noPat, installations: [], githubAccount: "linked" });

      render(
        <GithubIntegrationCard
          githubAppSlug="example-app"
          githubNotice="github_reauth_required"
        />
      );

      fireEvent.click(screen.getByRole("button", { name: "Reconnect GitHub" }));

      expect(mockSignIn).toHaveBeenCalledWith("github", {
        callbackUrl: "/settings#integrations",
      });
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("drops the old code from the install state, so a new install does not show it again", async () => {
    window.history.replaceState(null, "", "/settings?tab=1&github=installation_owned#integrations");
    try {
      mockIntegrationFetch({ token: noPat, installations: [] });

      render(
        <GithubIntegrationCard githubAppSlug="example-app" githubNotice="installation_owned" />
      );

      expect(
        await screen.findByRole("link", { name: /Install GitHub App/i })
      ).toHaveAttribute(
        "href",
        "https://github.com/apps/example-app/installations/new?state=%2Fsettings%3Ftab%3D1%23integrations"
      );
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  // The Account tab's Connect returns to `window.location.href`: a code still
  // in the URL would come back and read as the result of the new sign-in.
  it("drops the code from the URL once shown, and keeps the notice for this page view", async () => {
    window.history.replaceState(
      null,
      "",
      "/settings?tab=1&github=github_not_linked#integrations"
    );
    try {
      mockIntegrationFetch({ token: noPat, installations: [], githubAccount: "not_linked" });

      render(
        <GithubIntegrationCard githubAppSlug="example-app" githubNotice="github_not_linked" />
      );

      await screen.findByText("Connect GitHub to audit your repos");
      expect(window.location.search).toBe("?tab=1");
      expect(window.location.hash).toBe("#integrations");
      expect(window.location.pathname).toBe("/settings");
      expect(
        noticeWith("Connect your GitHub account to link the installation.")
      ).toBeDefined();
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("shows the notice without the App, and no sign-in that cannot work", async () => {
    mockIntegrationFetch({ token: noPat, installations: [], githubAccount: "not_linked" });

    const { rerender } = render(
      <GithubIntegrationCard githubAppSlug={null} githubNotice="installation_owned" />
    );

    expect(
      noticeWith("This GitHub App installation belongs to another user of this instance.")
    ).toBeDefined();
    expect(await screen.findByLabelText("Personal access token")).toBeInTheDocument();

    rerender(<GithubIntegrationCard githubAppSlug={null} githubNotice="github_not_linked" />);

    expect(noticeWith(APP_OFF_NOTICE_TITLE)).toBeDefined();
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
  });

  // Without the App there is no GitHub sign-in and no install: a notice whose
  // next step needs one says the App is off and points to the token instead.
  it.each([
    "github_not_linked",
    "github_reauth_required",
    "installation_not_visible",
    "github_unavailable",
  ] as const)("says the App is off for %s, with no step that needs the App", async (code) => {
    mockIntegrationFetch({ token: noPat, installations: [], githubAccount: "not_linked" });

    render(<GithubIntegrationCard githubAppSlug={null} githubNotice={code} />);

    const notice = noticeWith(APP_OFF_NOTICE_TITLE);
    expect(notice).toBeDefined();
    expect(notice).toHaveTextContent(APP_OFF_NOTICE_DETAIL);
    expect(notice).not.toHaveTextContent(/connect github|install the app|try again/i);
    expect(await screen.findByLabelText("Personal access token")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
  });
});

// The installations GET says whether the user's GitHub account is usable: every
// installation and repo list comes from that account.
describe("GithubIntegrationCard GitHub account state", () => {
  it.each([
    {
      githubAccount: "not_linked" as const,
      line: "Your GitHub account isn't connected.",
      action: "Connect GitHub",
    },
    {
      githubAccount: "reauth_required" as const,
      line: "Your GitHub sign-in expired.",
      action: "Reconnect GitHub",
    },
  ])("offers $action when the account is $githubAccount", async ({ githubAccount, line, action }) => {
    mockIntegrationFetch({
      token: noPat,
      installations: [appInstallation],
      githubAccount,
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText(line)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(mockSignIn).toHaveBeenCalledWith("github", {
      callbackUrl: expect.any(String),
    });
  });

  it("offers no sign-in when the account is linked", async () => {
    mockIntegrationFetch({
      token: noPat,
      installations: [appInstallation],
      githubAccount: "linked",
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(await screen.findByText("Connected as @octo-org")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Your GitHub account isn't connected.")).not.toBeInTheDocument();
  });

  it("offers no sign-in without the App: GitHub sign-in is off", async () => {
    mockIntegrationFetch({ token: noPat, installations: [], githubAccount: "not_linked" });

    render(<GithubIntegrationCard githubAppSlug={null} />);

    expect(await screen.findByLabelText("Personal access token")).toBeInTheDocument();
    expect(screen.queryByText("Your GitHub account isn't connected.")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^(Connect|Reconnect) GitHub$/ })
    ).not.toBeInTheDocument();
  });

  it("offers one sign-in when the notice already offers it", async () => {
    mockIntegrationFetch({ token: noPat, installations: [], githubAccount: "not_linked" });

    render(<GithubIntegrationCard githubAppSlug="example-app" githubNotice="github_not_linked" />);

    await screen.findByText("Connect GitHub to audit your repos");
    expect(screen.getAllByRole("button", { name: "Connect GitHub" })).toHaveLength(1);
    expect(screen.queryByText("Your GitHub account isn't connected.")).not.toBeInTheDocument();
  });
});

// Each installation has one owner. The ones the user's GitHub account can see
// but another user of the instance owns are left out of the list: the card
// says so, or the user would look for them.
describe("GithubIntegrationCard installations of other users", () => {
  it("says how many installations belong to another user, and the PAT way", async () => {
    mockIntegrationFetch({
      token: noPat,
      installations: [],
      githubAccount: "linked",
      skippedOwnedByOther: 2,
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(
      await screen.findByText(
        "2 installations your GitHub account can see belong to another user of this instance, so they don't show here. To audit their repos, use a personal access token."
      )
    ).toBeInTheDocument();
  });

  it("uses the singular for one installation", async () => {
    mockIntegrationFetch({
      token: noPat,
      installations: [],
      githubAccount: "linked",
      skippedOwnedByOther: 1,
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    expect(
      await screen.findByText(
        "1 installation your GitHub account can see belongs to another user of this instance, so it doesn't show here. To audit its repos, use a personal access token."
      )
    ).toBeInTheDocument();
  });

  it("says nothing when no installation was left out", async () => {
    mockIntegrationFetch({
      token: noPat,
      installations: [],
      githubAccount: "linked",
      skippedOwnedByOther: 0,
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    await screen.findByText("Connect GitHub to audit your repos");
    expect(screen.queryByText(/another user of this instance/)).not.toBeInTheDocument();
  });
});

// The cached repo list is empty until it is read from GitHub: right after the
// upgrade (`repositoriesSyncedAt` null, list []) and after an `added` webhook
// (sync time cleared, old list kept). A count would read "0" or stay stale, so
// the row says when the list loads instead.
describe("GithubIntegrationCard repo count of an installation", () => {
  it.each([
    { state: "never read (after the upgrade)", repositories: [] },
    { state: "cleared by an added event", repositories: [{ id: "1" }, { id: "2" }] },
  ])("shows no count when the list was $state", async ({ repositories }) => {
    mockIntegrationFetch({
      token: noPat,
      installations: [{ ...appInstallation, repositories, repositoriesSyncedAt: null }],
      githubAccount: "linked",
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    const row = (await screen.findByText("@octo-org")).closest("tr");
    expect(row).not.toBeNull();
    const reposCell = within(row!).getAllByRole("cell")[1]!;
    expect(reposCell).toHaveTextContent("Loads when you pick a repo for a project");
    expect(reposCell).not.toHaveTextContent(/\d/);
  });

  // Without the App no project can pick a repo from these installations, so
  // the row must not promise that the list loads there.
  it("says the list is not loaded when the App is off", async () => {
    mockIntegrationFetch({
      token: noPat,
      installations: [{ ...appInstallation, repositories: [], repositoriesSyncedAt: null }],
    });

    render(<GithubIntegrationCard githubAppSlug={null} />);

    const row = (await screen.findByText("@octo-org")).closest("tr");
    const reposCell = within(row!).getAllByRole("cell")[1]!;
    expect(reposCell).toHaveTextContent("Not loaded from GitHub");
    expect(reposCell).not.toHaveTextContent(/pick a repo|\d/);
  });

  it("shows the count of a list read from GitHub", async () => {
    mockIntegrationFetch({
      token: noPat,
      installations: [appInstallation],
      githubAccount: "linked",
    });

    render(<GithubIntegrationCard githubAppSlug="example-app" />);

    const row = (await screen.findByText("@octo-org")).closest("tr");
    expect(within(row!).getAllByRole("cell")[1]).toHaveTextContent(/^2$/);
  });
});

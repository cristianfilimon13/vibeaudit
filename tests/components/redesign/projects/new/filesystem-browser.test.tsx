import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FilesystemBrowser } from "@/components/redesign/projects/new/filesystem-browser";

const ROOT = "/srv/code";
const ENDPOINT = "/api/projects/discover/filesystem";

interface Listing {
  root: string;
  path: string;
  parent: string | null;
  entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
  truncated: boolean;
}

const rootListing: Listing = {
  root: ROOT,
  path: ROOT,
  parent: null,
  entries: [
    { name: "clients", path: `${ROOT}/clients`, isGitRepo: false },
    { name: "shop", path: `${ROOT}/shop`, isGitRepo: true },
  ],
  truncated: false,
};

const clientsListing: Listing = {
  root: ROOT,
  path: `${ROOT}/clients`,
  parent: ROOT,
  entries: [{ name: "acme", path: `${ROOT}/clients/acme`, isGitRepo: true }],
  truncated: false,
};

type Reply = { ok: boolean; body: unknown };

function mockServer(routes: Record<string, Reply>) {
  global.fetch = vi.fn((input: string | URL) => {
    const reply = routes[String(input)] ?? { ok: false, body: { code: "not_found" } };
    return Promise.resolve({ ok: reply.ok, json: async () => reply.body } as Response);
  }) as typeof fetch;
}

function fetchedUrls(): string[] {
  return (global.fetch as ReturnType<typeof vi.fn>).mock.calls.map(([url]) => String(url));
}

function pathQuery(path: string) {
  return `${ENDPOINT}?path=${encodeURIComponent(path)}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockServer({
    [ENDPOINT]: { ok: true, body: rootListing },
    [pathQuery(`${ROOT}/clients`)]: { ok: true, body: clientsListing },
  });
});

describe("FilesystemBrowser", () => {
  it("lists the root folders and marks git repos", async () => {
    render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

    const shopRow = (await screen.findByRole("button", { name: "Open shop" })).closest("li");
    expect(shopRow).not.toBeNull();
    expect(within(shopRow as HTMLElement).getByText("git")).toBeInTheDocument();

    const clientsRow = screen.getByRole("button", { name: "Open clients" }).closest("li");
    expect(within(clientsRow as HTMLElement).queryByText("git")).not.toBeInTheDocument();

    const crumbs = screen.getByRole("navigation", { name: "Folder path" });
    expect(within(crumbs).getByText(ROOT)).toHaveAttribute("aria-current", "page");
    expect(fetchedUrls()).toEqual([ENDPOINT]);
  });

  it("opens a folder, then goes back through the breadcrumb", async () => {
    render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open clients" }));
    expect(await screen.findByRole("button", { name: "Open acme" })).toBeInTheDocument();
    expect(fetchedUrls()).toContain(pathQuery(`${ROOT}/clients`));

    const crumbs = screen.getByRole("navigation", { name: "Folder path" });
    expect(within(crumbs).getByText("clients")).toHaveAttribute("aria-current", "page");

    fireEvent.click(within(crumbs).getByRole("button", { name: ROOT }));
    expect(await screen.findByRole("button", { name: "Open shop" })).toBeInTheDocument();
    expect(fetchedUrls().at(-1)).toBe(ENDPOINT);
  });

  it("hands the selected folder path to the form", async () => {
    const onSelect = vi.fn();
    render(<FilesystemBrowser selectedPath="" onSelect={onSelect} />);

    fireEvent.click(await screen.findByRole("button", { name: "Select shop" }));

    expect(onSelect).toHaveBeenCalledWith(`${ROOT}/shop`);
  });

  it("marks the row whose path is already selected", async () => {
    render(<FilesystemBrowser selectedPath={`${ROOT}/shop`} onSelect={vi.fn()} />);

    const selected = await screen.findByRole("button", { name: "Select shop" });
    expect(selected).toHaveAttribute("aria-pressed", "true");
    expect(selected).toHaveTextContent("Selected");
    expect(screen.getByRole("button", { name: "Select clients" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("says why a folder is empty", async () => {
    mockServer({ [ENDPOINT]: { ok: true, body: { ...rootListing, entries: [] } } });
    render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

    expect(
      await screen.findByText("No folders here. Dot folders and node_modules are hidden."),
    ).toBeInTheDocument();
  });

  it("says when the list is cut short", async () => {
    mockServer({ [ENDPOINT]: { ok: true, body: { ...rootListing, truncated: true } } });
    render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

    expect(await screen.findByText(/Showing the first 2 folders/)).toBeInTheDocument();
  });

  it("shows the server's reason when the root cannot be listed", async () => {
    mockServer({ [ENDPOINT]: { ok: false, body: { code: "root_missing" } } });
    render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

    expect(
      await screen.findByText("FS_PROJECT_ROOT points to a folder that does not exist."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Back to the root folder" }),
    ).not.toBeInTheDocument();
  });

  // An expired session: the proxy answers /api/* with a 307 to /auth/login,
  // fetch follows it, and the reply is the sign-in page as HTML with a 200.
  it("asks for a new sign-in when the session has ended, without crashing", async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        redirected: true,
        url: "http://localhost/auth/login?callbackUrl=%2Fapi%2Fprojects%2Fdiscover%2Ffilesystem",
        json: async () => {
          throw new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON");
        },
      } as unknown as Response),
    ) as typeof fetch;
    render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

    expect(
      await screen.findByText("Your session has ended. Sign in again to browse folders."),
    ).toBeInTheDocument();
  });

  // A session cookie that is present but no longer valid passes the proxy;
  // the route itself answers 401.
  it("asks for a new sign-in when the route answers 401", async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 401,
        redirected: false,
        json: async () => ({ error: "Unauthorized" }),
      } as unknown as Response),
    ) as typeof fetch;
    render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

    expect(
      await screen.findByText("Your session has ended. Sign in again to browse folders."),
    ).toBeInTheDocument();
  });

  // HTML collapses whitespace and accessible names are trimmed, so "shop" and
  // "shop " would look and read the same while they bind different paths.
  it("tells apart folder names that differ only in spaces", async () => {
    const spaced: Listing = {
      root: ROOT,
      path: ROOT,
      parent: null,
      entries: [
        { name: "a  b", path: `${ROOT}/a  b`, isGitRepo: false },
        { name: "a b", path: `${ROOT}/a b`, isGitRepo: false },
        { name: "shop", path: `${ROOT}/shop`, isGitRepo: false },
        { name: "shop ", path: `${ROOT}/shop `, isGitRepo: false },
      ],
      truncated: false,
    };
    const inside: Listing = {
      root: ROOT,
      path: `${ROOT}/shop `,
      parent: ROOT,
      entries: [],
      truncated: false,
    };
    mockServer({
      [ENDPOINT]: { ok: true, body: spaced },
      [pathQuery(`${ROOT}/shop `)]: { ok: true, body: inside },
    });
    const onSelect = vi.fn();
    render(<FilesystemBrowser selectedPath="" onSelect={onSelect} />);

    expect(await screen.findByRole("button", { name: "Select shop" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open a b" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open a␣␣b" })).toBeInTheDocument();
    expect(screen.getByText("shop␣")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Select shop␣" }));
    expect(onSelect).toHaveBeenCalledWith(`${ROOT}/shop `);

    fireEvent.click(screen.getByRole("button", { name: "Open shop␣" }));
    const crumbs = await screen.findByRole("navigation", { name: "Folder path" });
    await waitFor(() => {
      expect(within(crumbs).getByText("shop␣")).toHaveAttribute("aria-current", "page");
    });
  });

  it("shows an error, not a crash, when a 200 reply is not a folder listing", async () => {
    mockServer({ [ENDPOINT]: { ok: true, body: {} } });
    render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

    expect(await screen.findByText("Could not load folders.")).toBeInTheDocument();
  });

  it("offers the way back when a subfolder fails", async () => {
    mockServer({
      [ENDPOINT]: { ok: true, body: rootListing },
      [pathQuery(`${ROOT}/clients`)]: { ok: false, body: { code: "not_readable" } },
    });
    render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open clients" }));
    expect(
      await screen.findByText("VibeAudit cannot read that folder. Check its permissions."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back to the root folder" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Open shop" })).toBeInTheDocument();
    });
  });
  // A11y audit 2026-11-28 — M-03: a screen reader hears a state change only
  // when the state has a live-region role.
  describe("announced states", () => {
    it("announces the loading state politely", () => {
      global.fetch = vi.fn(() => new Promise(() => {})) as typeof fetch;
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

      expect(screen.getByRole("status")).toHaveTextContent("Loading folders…");
    });

    it("announces the empty state politely", async () => {
      mockServer({ [ENDPOINT]: { ok: true, body: { ...rootListing, entries: [] } } });
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

      const empty = await screen.findByText(
        "No folders here. Dot folders and node_modules are hidden.",
      );
      expect(empty).toHaveAttribute("role", "status");
    });

    it("announces a load error at once", async () => {
      mockServer({ [ENDPOINT]: { ok: false, body: { code: "root_missing" } } });
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

      const error = await screen.findByText("FS_PROJECT_ROOT points to a folder that does not exist.");
      expect(error).toHaveAttribute("role", "alert");
    });
  });

  // A11y audit 2026-11-28 — M-04: the explanation of the ␣ glyph lived in a
  // `title`, so only a mouse hover could read it.
  describe("the ␣ note", () => {
    const spacedListing: Listing = {
      root: ROOT,
      path: ROOT,
      parent: null,
      entries: [
        { name: "shop ", path: `${ROOT}/shop `, isGitRepo: false },
        { name: "blog", path: `${ROOT}/blog`, isGitRepo: false },
      ],
      truncated: false,
    };

    it("shows one visible note under the list when a name carries the glyph", async () => {
      mockServer({ [ENDPOINT]: { ok: true, body: spacedListing } });
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

      const note = await screen.findByText(/^␣ marks a space/);
      expect(note).toBeVisible();
      expect(screen.getAllByText(/^␣ marks a space/)).toHaveLength(1);
    });

    it("no longer hides the explanation in a title", async () => {
      mockServer({ [ENDPOINT]: { ok: true, body: spacedListing } });
      const { container } = render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);
      await screen.findByText(/^␣ marks a space/);

      expect(container.querySelector("[title]")).toBeNull();
    });

    it("points the buttons of a marked name at the note, and only those", async () => {
      mockServer({ [ENDPOINT]: { ok: true, body: spacedListing } });
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);
      const note = await screen.findByText(/^␣ marks a space/);

      for (const name of ["Open shop␣", "Select shop␣"]) {
        expect(screen.getByRole("button", { name })).toHaveAttribute("aria-describedby", note.id);
      }
      for (const name of ["Open blog", "Select blog"]) {
        expect(screen.getByRole("button", { name })).not.toHaveAttribute("aria-describedby");
      }
    });

    it("shows no note when no name carries the glyph", async () => {
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);
      await screen.findByRole("button", { name: "Open shop" });

      expect(screen.queryByText(/␣ marks a space/)).not.toBeInTheDocument();
    });

    it("shows the note when only the breadcrumb carries the glyph", async () => {
      mockServer({
        [ENDPOINT]: { ok: true, body: spacedListing },
        [pathQuery(`${ROOT}/shop `)]: {
          ok: true,
          body: { root: ROOT, path: `${ROOT}/shop `, parent: ROOT, entries: [], truncated: false },
        },
      });
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: "Open shop␣" }));

      const crumbs = await screen.findByRole("navigation", { name: "Folder path" });
      await waitFor(() => {
        expect(within(crumbs).getByText("shop␣")).toHaveAttribute("aria-current", "page");
      });
      expect(screen.getByText(/^␣ marks a space/)).toBeVisible();
    });
  });

  // A11y audit 2026-11-28 — M-08: opening a folder unmounts the button that
  // held focus. Focus must land on the folder list, not drop to the body.
  describe("focus after the listing changes", () => {
    it("leaves focus alone when the first listing loads", async () => {
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);
      await screen.findByRole("button", { name: "Open clients" });

      expect(document.body).toHaveFocus();
    });

    it("moves focus to the folder list after a folder opens", async () => {
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);

      fireEvent.click(await screen.findByRole("button", { name: "Open clients" }));
      await screen.findByRole("button", { name: "Open acme" });

      expect(screen.getByRole("group", { name: "Folders in clients" })).toHaveFocus();
    });

    it("moves focus to the folder list after a breadcrumb click", async () => {
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: "Open clients" }));
      await screen.findByRole("button", { name: "Open acme" });

      const crumbs = screen.getByRole("navigation", { name: "Folder path" });
      fireEvent.click(within(crumbs).getByRole("button", { name: ROOT }));
      await screen.findByRole("button", { name: "Open shop" });

      expect(screen.getByRole("group", { name: "Folders in the root folder" })).toHaveFocus();
    });

    it("keeps focus on the folder list when a folder fails and the user goes back", async () => {
      mockServer({
        [ENDPOINT]: { ok: true, body: rootListing },
        [pathQuery(`${ROOT}/clients`)]: { ok: false, body: { code: "not_readable" } },
      });
      render(<FilesystemBrowser selectedPath="" onSelect={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: "Open clients" }));
      await screen.findByText("VibeAudit cannot read that folder. Check its permissions.");

      fireEvent.click(screen.getByRole("button", { name: "Back to the root folder" }));
      await screen.findByRole("button", { name: "Open shop" });

      expect(screen.getByRole("group", { name: "Folders in the root folder" })).toHaveFocus();
    });
  });
});

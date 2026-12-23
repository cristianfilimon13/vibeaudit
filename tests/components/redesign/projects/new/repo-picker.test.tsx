import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RepoPicker } from "@/components/redesign/projects/new/repo-picker";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

class MockIntersectionObserver {
  observe() {}
  disconnect() {}
}

const fetchMock = vi.fn();

describe("RepoPicker", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    fetchMock.mockReset();
    vi.mocked(toast.error).mockClear();
    fetchMock.mockImplementation((input: string) => {
      if (input.startsWith("/api/projects/discover/detect")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            name: "app",
            branches: ["main"],
            languages: [{ name: "TypeScript" }],
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          repos: [
            {
              nameWithOwner: "acme/app",
              stars: 12,
              updatedAt: "2026-05-22T00:00:00.000Z",
              defaultBranch: "main",
              language: "TypeScript",
              sizeKb: 123,
            },
          ],
          hasMore: false,
        }),
      });
    });
  });

  it("renders the initial repo list and calls onPick", async () => {
    const onPick = vi.fn();
    render(<RepoPicker onPick={onPick} />);
    expect(await screen.findByText("acme/app")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /acme\/app/i }));
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({
        nameWithOwner: "acme/app",
        repoPath: "https://github.com/acme/app",
      })
    );
  });

  it("debounces search before refetching", async () => {
    render(<RepoPicker onPick={() => {}} />);
    await screen.findByText("acme/app");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByPlaceholderText(/Search repos/i), {
      target: { value: "audit" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 350));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringContaining("q=audit"),
        expect.anything()
      )
    );
  });

  it("supports paste URL flow", async () => {
    const onPick = vi.fn();
    render(<RepoPicker onPick={onPick} />);
    fireEvent.change(screen.getByLabelText(/GitHub repository URL/i), {
      target: { value: "https://github.com/acme/app" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Detect & continue/i }));
    await waitFor(() => expect(onPick).toHaveBeenCalled());
  });
  // A11y audit 2026-11-28 — H-02: a toast fades and sits away from the field.
  // The error stays on screen too, announced, and linked to its input.
  describe("inline errors", () => {
    function urlInput() {
      return screen.getByLabelText(/GitHub repository URL/i);
    }

    /** Route the URL check to `reply`; every other call keeps the default mock. */
    function mockDetect(reply: () => Promise<unknown>) {
      const base = fetchMock.getMockImplementation();
      fetchMock.mockImplementation((input: string, init?: unknown) =>
        input.startsWith("/api/projects/discover/detect") ? reply() : base?.(input, init)
      );
    }

    it("shows a failed repository load inline, toast kept", async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve({ ok: false, json: async () => ({ error: "GitHub rate limit hit" }) })
      );
      render(<RepoPicker onPick={() => {}} />);

      const alert = await screen.findByText("GitHub rate limit hit");
      expect(alert).toHaveAttribute("role", "alert");
      expect(toast.error).toHaveBeenCalledWith("GitHub rate limit hit");
    });

    it("shows a network failure of the repository load inline, toast kept", async () => {
      fetchMock.mockImplementation(() => Promise.reject(new TypeError("Failed to fetch")));
      render(<RepoPicker onPick={() => {}} />);

      const alert = await screen.findByText("Could not load repositories");
      expect(alert).toHaveAttribute("role", "alert");
      expect(toast.error).toHaveBeenCalledWith("Could not load repositories");
    });

    it("drops the load error once a later load succeeds", async () => {
      let failing = true;
      const base = fetchMock.getMockImplementation();
      fetchMock.mockImplementation((input: string, init?: unknown) =>
        failing
          ? Promise.resolve({ ok: false, json: async () => ({ error: "GitHub rate limit hit" }) })
          : base?.(input, init)
      );
      render(<RepoPicker onPick={() => {}} />);
      await screen.findByText("GitHub rate limit hit");

      failing = false;
      fireEvent.change(screen.getByPlaceholderText(/Search repos/i), { target: { value: "app" } });

      expect(await screen.findByText("acme/app")).toBeInTheDocument();
      expect(screen.queryByText("GitHub rate limit hit")).not.toBeInTheDocument();
    });

    it("shows an invalid URL inline and links it to the URL input, toast kept", async () => {
      render(<RepoPicker onPick={() => {}} />);
      await screen.findByText("acme/app");

      fireEvent.change(urlInput(), { target: { value: "not a url" } });
      fireEvent.click(screen.getByRole("button", { name: /Detect & continue/i }));

      const alert = await screen.findByText("Enter a valid GitHub repository URL");
      expect(alert).toHaveAttribute("role", "alert");
      expect(urlInput()).toHaveAttribute("aria-invalid", "true");
      expect(urlInput()).toHaveAttribute("aria-describedby", alert.id);
      expect(toast.error).toHaveBeenCalledWith("Enter a valid GitHub repository URL");
    });

    it("clears the URL error and the field link when the user edits the URL", async () => {
      render(<RepoPicker onPick={() => {}} />);
      await screen.findByText("acme/app");
      fireEvent.change(urlInput(), { target: { value: "not a url" } });
      fireEvent.click(screen.getByRole("button", { name: /Detect & continue/i }));
      await screen.findByText("Enter a valid GitHub repository URL");

      fireEvent.change(urlInput(), { target: { value: "https://github.com/acme/app" } });

      expect(screen.queryByText("Enter a valid GitHub repository URL")).not.toBeInTheDocument();
      expect(urlInput()).not.toHaveAttribute("aria-invalid");
      expect(urlInput()).not.toHaveAttribute("aria-describedby");
    });

    it("shows the server's reason when the URL cannot be inspected", async () => {
      mockDetect(() =>
        Promise.resolve({ ok: false, json: async () => ({ error: "Repository not found" }) })
      );
      render(<RepoPicker onPick={() => {}} />);
      await screen.findByText("acme/app");

      fireEvent.change(urlInput(), { target: { value: "https://github.com/acme/ghost" } });
      fireEvent.click(screen.getByRole("button", { name: /Detect & continue/i }));

      const alert = await screen.findByText("Repository not found");
      expect(alert).toHaveAttribute("role", "alert");
      expect(urlInput()).toHaveAttribute("aria-describedby", alert.id);
      expect(toast.error).toHaveBeenCalledWith("Repository not found");
    });

    it("shows a network failure of the URL check inline, toast kept", async () => {
      mockDetect(() => Promise.reject(new TypeError("Failed to fetch")));
      render(<RepoPicker onPick={() => {}} />);
      await screen.findByText("acme/app");

      fireEvent.change(urlInput(), { target: { value: "https://github.com/acme/app" } });
      fireEvent.click(screen.getByRole("button", { name: /Detect & continue/i }));

      const message = "Could not reach repository — check your network and try again";
      const alert = await screen.findByText(message);
      expect(alert).toHaveAttribute("role", "alert");
      expect(urlInput()).toHaveAttribute("aria-describedby", alert.id);
      expect(toast.error).toHaveBeenCalledWith(message);
    });

    it("clears the URL error when the user tries again", async () => {
      const message = "Could not reach repository — check your network and try again";
      let calls = 0;
      // The first check fails; the second never answers, so the old alert is
      // the only thing that could still be on screen.
      mockDetect(() => {
        calls += 1;
        return calls === 1 ? Promise.reject(new TypeError("Failed to fetch")) : new Promise(() => {});
      });
      render(<RepoPicker onPick={() => {}} />);
      await screen.findByText("acme/app");
      fireEvent.change(urlInput(), { target: { value: "https://github.com/acme/app" } });
      fireEvent.click(screen.getByRole("button", { name: /Detect & continue/i }));
      await screen.findByText(message);

      fireEvent.click(screen.getByRole("button", { name: /Detect & continue/i }));

      expect(screen.queryByText(message)).not.toBeInTheDocument();
    });
  });

  // A11y audit 2026-12-01 — M-10: the owner filter showed its state by class only.
  it("exposes the selected owner filter", async () => {
    render(<RepoPicker onPick={() => {}} />);
    const owner = await screen.findByRole("button", { name: "acme" });
    const all = screen.getByRole("button", { name: "All" });
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(owner).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(owner);

    expect(owner).toHaveAttribute("aria-pressed", "true");
    expect(all).toHaveAttribute("aria-pressed", "false");
  });

  // A11y audit 2026-11-28 — M-09: amber-700 is 2.65:1 on the dark card.
  it("keeps the settings link readable in both themes when no token is set", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve({
        ok: false,
        json: async () => ({ code: "NO_GITHUB_TOKEN", error: "No token" }),
      })
    );
    render(<RepoPicker onPick={() => {}} />);

    const link = await screen.findByRole("link", { name: "Open settings" });
    expect(link).toHaveClass("text-amber-700", "dark:text-amber-400");
  });
});

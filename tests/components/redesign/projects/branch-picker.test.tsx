import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BranchPicker } from "@/components/redesign/projects/branch-picker";

// The branch of the next run. The list loads when the picker opens. A list that
// does not load keeps the main branch and says why, so Run audit still works.

const fetchMock = vi.fn();
const onChange = vi.fn();

function branchList(branches: string[], currentBranch: string | null = null) {
  return new Response(JSON.stringify({ branches, mainBranch: "main", currentBranch }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function failure(body: string, status: number) {
  return new Response(body, { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async () => branchList(["main", "fix/auth", "fix/ui"]));
  onChange.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  // jsdom has neither. Radix measures the popover with a ResizeObserver.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function Picker({ initial = "main" }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return (
    <BranchPicker
      projectId="p1"
      mainBranch="main"
      value={value}
      onChange={(branch) => {
        onChange(branch);
        setValue(branch);
      }}
    />
  );
}

const trigger = (branch = "main") =>
  screen.getByRole("button", { name: `Branch of the next run: ${branch}` });
const search = () => screen.getByRole("combobox", { name: "Search branches" });
const options = () =>
  screen.queryAllByRole("option").map((option) => option.textContent?.trim());
const activeOption = () =>
  document
    .getElementById(search().getAttribute("aria-activedescendant") ?? "")
    ?.textContent?.trim();

async function open(initial?: string) {
  render(<Picker initial={initial} />);
  fireEvent.click(trigger(initial));
  await waitFor(() => expect(screen.queryByText("Loading branches…")).not.toBeInTheDocument());
}

describe("BranchPicker", () => {
  it("asks for the branches only when it opens", async () => {
    render(<Picker />);
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(trigger());

    await screen.findByRole("option", { name: "fix/auth" });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/projects/p1/branches", {
      signal: expect.any(AbortSignal),
    });
  });

  it("marks the main branch, the checked-out branch and the choice", async () => {
    fetchMock.mockImplementation(async () => branchList(["main", "fix/auth"], "fix/auth"));
    await open();

    expect(options()).toEqual(["main main branch", "fix/auth checked out"]);
    expect(screen.getByRole("option", { name: /^main/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("option", { name: /^fix\/auth/ })).toHaveAttribute(
      "aria-selected",
      "false"
    );
  });

  it("sends the choice and closes, and says that the run does not count", async () => {
    await open();
    expect(screen.queryByText(/Does not count in the project grade/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("option", { name: "fix/auth" }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith("fix/auth");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(trigger("fix/auth")).toBeInTheDocument();
    expect(screen.getByText("· Does not count in the project grade.")).toBeInTheDocument();
  });

  it("narrows the list to the search, in any letter case", async () => {
    await open();

    fireEvent.change(search(), { target: { value: " AUTH " } });
    expect(options()).toEqual(["fix/auth"]);

    fireEvent.change(search(), { target: { value: "nothing" } });
    expect(options()).toEqual([]);
    expect(screen.getByRole("status")).toHaveTextContent('No branch matches "nothing".');
  });

  it("moves with the arrow keys and chooses with Enter", async () => {
    await open();
    expect(activeOption()).toBe("main main branch");

    fireEvent.keyDown(search(), { key: "ArrowDown" });
    expect(activeOption()).toBe("fix/auth");
    fireEvent.keyDown(search(), { key: "ArrowUp" });
    fireEvent.keyDown(search(), { key: "ArrowUp" });
    expect(activeOption()).toBe("fix/ui");

    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onChange).toHaveBeenCalledExactlyOnceWith("fix/ui");
  });

  it("chooses nothing with Enter when no branch matches", async () => {
    await open();

    fireEvent.change(search(), { target: { value: "nothing" } });
    fireEvent.keyDown(search(), { key: "Enter" });

    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows 50 of a long list, and the search reaches the rest", async () => {
    const branches = ["main", ...Array.from({ length: 79 }, (_, i) => `topic-${i}`)];
    fetchMock.mockImplementation(async () => branchList(branches));
    await open();

    expect(options()).toHaveLength(50);
    expect(screen.getByRole("status")).toHaveTextContent(
      "50 of 80 branches. Type to narrow the list."
    );

    fireEvent.change(search(), { target: { value: "topic-78" } });
    expect(options()).toEqual(["topic-78"]);
  });

  it("keeps the main branch and the reason when the list does not load", async () => {
    fetchMock.mockImplementationOnce(async () =>
      failure(JSON.stringify({ error: "GitHub did not answer." }), 503)
    );
    await open("fix/auth");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("GitHub did not answer.");
    expect(options()).toEqual(["main main branch", "fix/auth"]);

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    await screen.findByRole("option", { name: "fix/ui" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["the network", async () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a page that is not JSON", async () => failure("<html>", 502)],
    ["a body with no branches", async () => failure("{}", 200)],
    [
      "a branch that is not a name",
      async () => failure('{"branches":["main",null],"currentBranch":null}', 200),
    ],
    [
      "a checked-out branch that is not a name",
      async () => failure('{"branches":["main"],"currentBranch":123}', 200),
    ],
  ])("gives its own reason when the failure is %s", async (_label, answer) => {
    fetchMock.mockImplementation(answer);
    await open();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "VibeAudit could not list the branches. The main branch still works."
    );
    fireEvent.click(screen.getByRole("option", { name: /^main/ }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("main");
  });

  it("drops the answer of a picker that closed", async () => {
    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    render(<Picker />);
    fireEvent.click(trigger());
    const { signal } = fetchMock.mock.calls[0][1] as { signal: AbortSignal };

    fireEvent.keyDown(search(), { key: "Escape" });

    expect(signal.aborted).toBe(true);
    answer(branchList(["main", "stale"]));
    fetchMock.mockImplementation(async () => branchList(["main", "fresh"]));
    fireEvent.click(trigger());
    await screen.findByRole("option", { name: "fresh" });
    expect(screen.queryByRole("option", { name: "stale" })).not.toBeInTheDocument();
  });
});

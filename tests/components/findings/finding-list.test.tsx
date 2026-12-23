import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";

import { FindingList } from "@/components/findings/finding-list";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("@/components/accepted-risks/mark-as-accepted-risk-modal", () => ({
  MarkAsAcceptedRiskModal: () => null,
}));

function makeFinding(
  id: string,
  title: string,
  status = "OPEN",
  lineageStatus: string | null = null
) {
  return {
    id,
    severity: "HIGH",
    status,
    title,
    description: `${title} description`,
    filePath: "src/app/page.tsx",
    lineNumber: 12,
    codeSnippet: null,
    suggestion: "Fix it.",
    category: "Security",
    findingRef: id,
    lineageStatus,
  };
}

describe("FindingList", () => {
  it("renders findings in Active, Accepted risk, Resolved / Fixed order", () => {
    render(
      <FindingList
        findings={[
          makeFinding("accepted", "Accepted finding", "ACCEPTED_RISK"),
          makeFinding("resolved", "Resolved finding", "OPEN", "RESOLVED"),
          makeFinding("active", "Active finding", "OPEN", "NEW"),
          makeFinding("fixed", "Fixed finding", "FIXED", "CARRIED_OVER"),
        ]}
      />
    );

    const text = screen.getByText("Active").parentElement?.parentElement?.textContent ?? "";
    expect(text.indexOf("Active")).toBeLessThan(text.indexOf("Accepted risk"));
    expect(text.indexOf("Accepted risk")).toBeLessThan(text.indexOf("Resolved / Fixed"));
    expect(text.indexOf("Active finding")).toBeLessThan(text.indexOf("Accepted finding"));
    expect(text.indexOf("Accepted finding")).toBeLessThan(text.indexOf("Resolved finding"));
    expect(screen.getByText("✨ New")).toBeInTheDocument();
    expect(screen.getByText("Resolved")).toBeInTheDocument();
    expect(screen.getAllByText("Fixed").length).toBeGreaterThanOrEqual(1);
  });

  it("omits empty tier groups and shows the empty-active notice", () => {
    render(
      <FindingList
        findings={[
          makeFinding("accepted", "Accepted finding", "ACCEPTED_RISK"),
          makeFinding("fixed", "Fixed finding", "FIXED"),
        ]}
      />
    );

    expect(screen.getByText("Nothing to fix here")).toBeInTheDocument();
    expect(screen.queryByText("Active")).not.toBeInTheDocument();
    expect(screen.getByText("Accepted risk")).toBeInTheDocument();
    expect(screen.getByText("Resolved / Fixed")).toBeInTheDocument();
  });

  it("shows fixed, not new, for fixed findings introduced in the current run", () => {
    render(
      <FindingList
        findings={[
          makeFinding("fixed-new", "Fixed current-run finding", "FIXED", "NEW"),
        ]}
      />
    );

    expect(screen.getByText("Resolved / Fixed")).toBeInTheDocument();
    expect(screen.getByText("Fixed")).toBeInTheDocument();
    expect(screen.queryByText("✨ New")).not.toBeInTheDocument();
  });

  // The tier dims the title colour, not the card opacity.
  it("dims accepted and resolved cards by colour, not active cards", () => {
    const { container } = render(
      <FindingList
        findings={[
          makeFinding("active", "Active finding"),
          makeFinding("accepted", "Accepted finding", "ACCEPTED_RISK"),
          makeFinding("resolved", "Resolved finding", "OPEN", "RESOLVED"),
        ]}
      />
    );

    expect(screen.getByText("Active finding")).not.toHaveClass("text-ink-600");
    expect(screen.getByText("Accepted finding")).toHaveClass("text-ink-600");
    expect(screen.getByText("Resolved finding")).toHaveClass("text-ink-600");
    expect(container.querySelectorAll(".opacity-60")).toHaveLength(0);
  });

  // An empty state that appears after a filter or a refetch is
  // announced only when it is a live region.
  it("announces the empty state as a status", () => {
    render(<FindingList findings={[]} />);
    expect(screen.getByRole("status")).toHaveTextContent("No findings.");
  });

  it("keeps accepted-risk findings expandable", () => {
    render(
      <FindingList
        findings={[
          makeFinding("accepted", "Accepted finding", "ACCEPTED_RISK"),
        ]}
      />
    );

    fireEvent.click(screen.getByText("Accepted finding"));

    expect(
      within(screen.getByText("What\u0027s wrong").parentElement as HTMLElement).getByText(
        "Accepted finding description"
      )
    ).toBeInTheDocument();
  });
});

// A git source is re-checked at its last commit. When the verdict
// says the fix is not there, the server's notice tells the user why.
describe("FindingList — Verify on a git source", () => {
  const GIT_NOTICE = "The re-check read the last commit. Uncommitted changes are not included.";
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    vi.mocked(toast.info).mockClear();
  });

  function stubRescan(body: unknown) {
    global.fetch = vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => body }) as unknown as typeof fetch;
  }

  it("shows the notice when the finding comes back still present", async () => {
    stubRescan({ results: [{ findingId: "resolved", verdict: "STILL_PRESENT" }], notice: GIT_NOTICE });
    render(<FindingList runId="run-1" findings={[makeFinding("resolved", "Resolved finding", "RESOLVED")]} />);

    fireEvent.click(screen.getByRole("button", { name: /verify/i }));

    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(GIT_NOTICE));
  });

  it("does not show the notice when the finding is fixed", async () => {
    stubRescan({ results: [{ findingId: "resolved", verdict: "FIXED" }], notice: GIT_NOTICE });
    render(<FindingList runId="run-1" findings={[makeFinding("resolved", "Resolved finding", "RESOLVED")]} />);

    fireEvent.click(screen.getByRole("button", { name: /verify/i }));

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.info).not.toHaveBeenCalled();
  });
});

// A check that crashed has no verdict: "still present — reverted to open" would
// report a result that nobody has.
describe("FindingList — Verify that fails", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("toasts an error with the cause and no verdict", async () => {
    const reasoning = "Automated re-verification failed. Cause: no result after 6 turn(s)";
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ findingId: "resolved", verdict: "STILL_PRESENT", reasoning, failed: true }],
        notice: "The re-check read the last commit. Uncommitted changes are not included.",
      }),
    }) as unknown as typeof fetch;
    render(<FindingList runId="run-1" findings={[makeFinding("resolved", "Resolved finding", "RESOLVED")]} />);

    fireEvent.click(screen.getByRole("button", { name: /verify/i }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Re-check failed. The finding keeps its status.",
        expect.objectContaining({ description: reasoning })
      )
    );
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });
});

// A status change takes the pressed button away and moves the card to
// another tier section. React unmounts the card and mounts a new one there (the
// "False positive" section is a different parent); "Resolved" stays in the
// Active tier and keeps the same node. Focus must follow in both cases.
describe("FindingList — focus after a status change", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  // The harness plays the page: a fake server applies the PATCH, and onUpdate
  // re-reads it, like `fetchFindings`.
  function renderWithServer(initial: ReturnType<typeof makeFinding>[]) {
    let server = initial;
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const id = String(input).split("/").pop();
      const { status } = JSON.parse(String(init?.body));
      server = server.map((finding) => (finding.id === id ? { ...finding, status } : finding));
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    function Harness() {
      const [findings, setFindings] = useState(initial);
      return (
        <FindingList
          projectId="project-1"
          findings={findings}
          onUpdate={() => setFindings(server)}
        />
      );
    }
    return render(<Harness />);
  }

  function toggleOf(title: string) {
    return screen.getByRole("button", { name: new RegExp(title) });
  }

  it("focuses the toggle of a card that moves to another tier section", async () => {
    renderWithServer([makeFinding("a", "First finding"), makeFinding("b", "Second finding")]);
    fireEvent.click(toggleOf("First finding"));
    const before = toggleOf("First finding");

    const action = screen.getByRole("button", { name: "False Positive" });
    action.focus();
    fireEvent.click(action);

    await waitFor(() =>
      expect(toggleOf("First finding").closest("section")).toHaveTextContent("False positive")
    );
    // The card is a new element in the new section: the old one is gone.
    expect(before.isConnected).toBe(false);
    expect(toggleOf("First finding")).toHaveFocus();
  });

  it("focuses the toggle of a card that stays in its tier section", async () => {
    renderWithServer([makeFinding("a", "First finding"), makeFinding("b", "Second finding")]);
    fireEvent.click(toggleOf("First finding"));
    const before = toggleOf("First finding");

    const action = screen.getByRole("button", { name: "Mark as Resolved" });
    action.focus();
    fireEvent.click(action);

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Mark as Resolved" })).not.toBeInTheDocument()
    );
    expect(toggleOf("First finding")).toBe(before);
    expect(before).toHaveFocus();
  });

  it("leaves focus alone when the update fails", async () => {
    renderWithServer([makeFinding("a", "First finding")]);
    global.fetch = vi.fn(async () => ({ ok: false, json: async () => ({}) }) as Response) as unknown as typeof fetch;
    fireEvent.click(toggleOf("First finding"));

    const action = screen.getByRole("button", { name: "False Positive" });
    action.focus();
    fireEvent.click(action);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to update finding"));
    expect(action).toHaveFocus();
  });
});

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A11y H-02: every error stays on screen as an alert (the toast stays too).
// A11y M-02: the mode buttons and the domain chips expose their state, and the
// chips form a named group.

const mockToastError = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({ toast: { error: mockToastError, success: vi.fn() } }));

import { MarkAsAcceptedRiskModal } from "@/components/accepted-risks/mark-as-accepted-risk-modal";

type FetchHandler = (url: string, init?: RequestInit) => unknown;

function mockFetch(handler: FetchHandler) {
  global.fetch = vi.fn((input: string | URL, init?: RequestInit) =>
    Promise.resolve(handler(String(input), init))
  ) as unknown as typeof fetch;
}

function json(body: unknown, ok = true) {
  return { ok, json: async () => body };
}

const EXISTING = [{ id: "r1", arId: "AR-1", title: "Legacy SQL" }];

function renderModal() {
  return render(
    <MarkAsAcceptedRiskModal
      projectId="proj-1"
      findingId="f-1"
      open
      onOpenChange={() => {}}
      onSuccess={() => {}}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("MarkAsAcceptedRiskModal mode buttons", () => {
  it("exposes the chosen mode with aria-pressed", async () => {
    mockFetch(() => json({ data: EXISTING }));
    renderModal();

    const useExisting = await screen.findByRole("button", { name: "Use existing" });
    const createNew = screen.getByRole("button", { name: "Create new" });
    await waitFor(() => expect(useExisting).toBeEnabled());
    expect(useExisting).toHaveAttribute("aria-pressed", "true");
    expect(createNew).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(createNew);
    expect(useExisting).toHaveAttribute("aria-pressed", "false");
    expect(createNew).toHaveAttribute("aria-pressed", "true");
  });
});

describe("MarkAsAcceptedRiskModal domain chips", () => {
  it("groups the chips under the Domains label and exposes their state", async () => {
    mockFetch(() => json({ data: [] }));
    renderModal();

    await screen.findByPlaceholderText(/Brief description/);
    const group = screen.getByRole("group", { name: /^Domains/ });
    const security = within(group).getByRole("button", { name: "SECURITY" });
    expect(security).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(security);
    expect(security).toHaveAttribute("aria-pressed", "true");
  });
});

describe("MarkAsAcceptedRiskModal errors", () => {
  it("shows the missing title as an alert linked to the title field", async () => {
    mockFetch(() => json({ data: [] }));
    renderModal();

    await screen.findByPlaceholderText(/Brief description/);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Title is required");
    const title = screen.getByLabelText(/^Title/);
    expect(title).toHaveAttribute("aria-invalid", "true");
    expect(title).toHaveAttribute("aria-describedby", alert.id);
    expect(mockToastError).toHaveBeenCalledWith("Title is required");
  });

  it("shows the missing domain as an alert linked to the domain group", async () => {
    mockFetch(() => json({ data: [] }));
    renderModal();

    await screen.findByPlaceholderText(/Brief description/);
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Select at least one domain");
    expect(screen.getByLabelText(/^Title/)).not.toHaveAttribute("aria-invalid");
    expect(screen.getByRole("group", { name: /^Domains/ })).toHaveAttribute(
      "aria-describedby",
      alert.id
    );
  });

  it("shows the missing selection as an alert linked to the select", async () => {
    mockFetch(() => json({ data: EXISTING }));
    renderModal();

    const useExisting = await screen.findByRole("button", { name: "Use existing" });
    await waitFor(() => expect(useExisting).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Select an accepted risk");
    const select = screen.getByRole("combobox");
    expect(select).toHaveAttribute("aria-invalid", "true");
    expect(select).toHaveAttribute("aria-describedby", alert.id);
  });

  it("clears an error about a field the new mode does not show", async () => {
    mockFetch(() => json({ data: EXISTING }));
    renderModal();

    const useExisting = await screen.findByRole("button", { name: "Use existing" });
    await waitFor(() => expect(useExisting).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create new" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText("Title is required");

    // The title field goes away with the mode, so its error must go too.
    fireEvent.click(useExisting);

    expect(screen.queryByText("Title is required")).toBeNull();
    expect(screen.getByRole("combobox")).not.toHaveAttribute("aria-invalid");
  });

  /** The risks request stays open until the test answers it. */
  function holdRiskList() {
    let answer: (body: unknown) => void = () => {};
    global.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = (body) => resolve(json(body));
        })
    ) as unknown as typeof fetch;
    return (body: unknown) => answer(body);
  }

  it("drops the selection error when an empty list switches to Create new", async () => {
    // Confirm lands before the list. The list comes back empty, the modal
    // switches to Create new, and the select the error named goes away.
    const answerList = holdRiskList();
    renderModal();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText("Select an accepted risk");

    await act(async () => answerList({ data: [] }));

    await screen.findByPlaceholderText(/Brief description/);
    expect(screen.queryByText("Select an accepted risk")).toBeNull();
  });

  it("keeps a title error when an empty list confirms Create new", async () => {
    const answerList = holdRiskList();
    renderModal();
    fireEvent.click(screen.getByRole("button", { name: "Create new" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText("Title is required");

    await act(async () => answerList({ data: [] }));

    expect(screen.getByText("Title is required")).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Brief description/)).toHaveAttribute("aria-invalid", "true");
  });

  it("shows a failed create as an alert", async () => {
    mockFetch((url, init) => {
      if (init?.method === "POST") return json({}, false);
      return json({ data: [] });
    });
    renderModal();

    await screen.findByPlaceholderText(/Brief description/);
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });
    fireEvent.click(screen.getByRole("button", { name: "SECURITY" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Failed to create accepted risk")
    );
    expect(mockToastError).toHaveBeenCalledWith("Failed to create accepted risk");
  });

  it("shows a failed finding update as an alert", async () => {
    mockFetch((url, init) => {
      if (init?.method === "POST") return json({ id: "new-risk" });
      if (init?.method === "PATCH") return json({}, false);
      return json({ data: [] });
    });
    renderModal();

    await screen.findByPlaceholderText(/Brief description/);
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });
    fireEvent.click(screen.getByRole("button", { name: "SECURITY" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Failed to update finding")
    );
  });

  it("shows a network failure as an alert", async () => {
    mockFetch((url, init) => {
      if (init?.method === "POST") throw new Error("offline");
      return json({ data: [] });
    });
    renderModal();

    await screen.findByPlaceholderText(/Brief description/);
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });
    fireEvent.click(screen.getByRole("button", { name: "SECURITY" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong")
    );
  });
});

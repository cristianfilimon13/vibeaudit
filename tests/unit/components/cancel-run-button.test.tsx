import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routerPushMock = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPushMock }),
}));

const toastSuccessMock = vi.hoisted(() => vi.fn());
const toastErrorMock = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({
  toast: { success: toastSuccessMock, error: toastErrorMock },
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "p1",
    projectSlug: "p1",
    resolveRunId: (s: string) => s,
    resolveRunSlug: (id: string) => id,
  }),
}));

import { CancelRunButton } from "@/components/audit/cancel-run-button";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = fetchMock as unknown as typeof fetch;
  fetchMock.mockReset();
});

describe("<CancelRunButton />", () => {
  it("opens the confirm modal on click", () => {
    render(<CancelRunButton runId="r1" />);
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));

    expect(screen.getByText("Cancel this audit?")).toBeInTheDocument();
    expect(
      screen.getByText(/Work already done .* will be preserved/)
    ).toBeInTheDocument();
  });

  it("on confirm with 200: toasts success and redirects to project page", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    });

    render(<CancelRunButton runId="r1" />);
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Yes, cancel/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/runs/r1/cancel",
        expect.objectContaining({ method: "POST" })
      );
    });
    expect(toastSuccessMock).toHaveBeenCalledWith("Audit canceled.");
    expect(routerPushMock).toHaveBeenCalledWith("/projects/p1");
  });

  it("on 409 (already terminal): toasts error with the status and closes modal", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: "run_already_terminal", status: "COMPLETED" }),
    });

    render(<CancelRunButton runId="r1" />);
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Yes, cancel/i }));

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("completed")
      );
    });
    expect(routerPushMock).not.toHaveBeenCalled();
  });

  it("on network failure: toasts generic error", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network down"));

    render(<CancelRunButton runId="r1" />);
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Yes, cancel/i }));

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not cancel — please retry."
      );
    });
  });

  it("disabled prop disables the trigger", () => {
    render(<CancelRunButton runId="r1" disabled />);
    expect(screen.getByRole("button", { name: /^Cancel$/i })).toBeDisabled();
  });
});

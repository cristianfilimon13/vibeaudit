import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A11y M-02: each form control is named by its visible label, and the Domains
// toggles form a named group whose buttons expose their selected state.
// A11y H-02: every validation or save error stays on screen as an alert, and
// the title error is linked to the title field. The toast stays beside it.

const mockToastError = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({ toast: { error: mockToastError, success: vi.fn() } }));

import { AcceptedRiskForm } from "@/components/accepted-risks/accepted-risk-form";

function renderForm() {
  return render(
    <AcceptedRiskForm projectId="proj-1" open onOpenChange={() => {}} onSaved={() => {}} />
  );
}

describe("AcceptedRiskForm labels", () => {
  it("names the title, description and expiry fields by their labels", () => {
    renderForm();
    expect(screen.getByLabelText(/^Title/)).toHaveAttribute(
      "placeholder",
      "e.g. Known SQL injection in legacy endpoint"
    );
    expect(screen.getByLabelText(/^Description/).tagName).toBe("TEXTAREA");
    expect(screen.getByLabelText(/^Expires At/)).toHaveAttribute("type", "date");
  });

  it("groups the domain toggles under the Domains label and exposes their state", () => {
    renderForm();
    const group = screen.getByRole("group", { name: /^Domains/ });
    const security = within(group).getByRole("button", { name: "SECURITY" });
    expect(security).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(security);
    expect(security).toHaveAttribute("aria-pressed", "true");
  });
});

describe("AcceptedRiskForm errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the title error as an alert linked to the title field", () => {
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Title is required");
    const title = screen.getByLabelText(/^Title/);
    expect(title).toHaveAttribute("aria-invalid", "true");
    expect(title).toHaveAttribute("aria-describedby", alert.id);
    expect(mockToastError).toHaveBeenCalledWith("Title is required");
  });

  it("clears the title link once the title is typed", () => {
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const title = screen.getByLabelText(/^Title/);
    expect(title).not.toHaveAttribute("aria-invalid");
    expect(title).not.toHaveAttribute("aria-describedby");
  });

  it("shows the missing-domain error as an alert, not tied to the title", () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(screen.getByRole("alert")).toHaveTextContent("At least one domain is required");
    expect(screen.getByLabelText(/^Title/)).not.toHaveAttribute("aria-invalid");
    expect(mockToastError).toHaveBeenCalledWith("At least one domain is required");
  });

  it("links the missing-domain error to the Domains group", () => {
    renderForm();
    const group = screen.getByRole("group", { name: /^Domains/ });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    // The title error is not about the domains.
    expect(group).not.toHaveAttribute("aria-describedby");

    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(group).toHaveAttribute("aria-describedby", screen.getByRole("alert").id);
  });

  it("clears the Domains link once a domain is picked", () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    const group = screen.getByRole("group", { name: /^Domains/ });

    fireEvent.click(within(group).getByRole("button", { name: "SECURITY" }));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(group).not.toHaveAttribute("aria-describedby");
  });

  it("shows a failed save as an alert", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: "Title already used" }),
    });
    renderForm();
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });
    fireEvent.click(screen.getByRole("button", { name: "SECURITY" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Title already used")
    );
    expect(mockToastError).toHaveBeenCalledWith("Title already used");
  });

  it("shows a network failure as an alert", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("offline"));
    renderForm();
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: "Legacy SQL" } });
    fireEvent.click(screen.getByRole("button", { name: "SECURITY" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong")
    );
  });
});

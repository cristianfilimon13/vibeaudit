import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DuplicateBanner } from "@/components/redesign/projects/new/duplicate-banner";

describe("DuplicateBanner", () => {
  it("renders existing project details and calls onConfirm", () => {
    const onConfirm = vi.fn();
    render(
      <DuplicateBanner
        existingSlug="proj-1"
        existingName="Existing Project"
        repoPath="https://github.com/acme/app"
        onConfirm={onConfirm}
      />
    );

    expect(screen.getByText(/Existing Project/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open existing/i })).toHaveAttribute(
      "href",
      "/projects/proj-1"
    );
    fireEvent.click(screen.getByRole("button", { name: /Create anyway/i }));
    expect(onConfirm).toHaveBeenCalled();
  });
  // A11y audit 2026-11-28 — M-03: the banner mounts after the user presses
  // Save. Without a role, a screen reader says nothing and the user waits.
  it("is announced as an alert when it appears", () => {
    render(
      <DuplicateBanner
        existingSlug="proj-1"
        existingName="Existing Project"
        repoPath="https://github.com/acme/app"
        onConfirm={vi.fn()}
      />
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Existing Project already uses https://github.com/acme/app.");
    expect(alert).toContainElement(screen.getByRole("button", { name: /Create anyway/i }));
  });
});

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import QualityReviewHelpPage from "@/app/help/quality-review/page";

// The help page speaks to the operator, who is also the only user. It makes
// no promise of an admin screen that does not exist.
describe("QualityReviewHelpPage", () => {
  it("renders the four help sections", () => {
    render(<QualityReviewHelpPage />);

    expect(screen.getByRole("heading", { name: "What is quality review?" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Why it exists" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Examples" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Raw findings stay" })).toBeInTheDocument();
  });

  it("links back to the dashboard", () => {
    render(<QualityReviewHelpPage />);

    expect(screen.getByRole("link", { name: "Back to dashboard" })).toHaveAttribute(
      "href",
      "/dashboard"
    );
  });

  it("says the auditor's text stays untouched, with secrets as the one exception", () => {
    render(<QualityReviewHelpPage />);

    expect(
      screen.getByText(
        "Quality review never rewrites a finding's text: its description, suggestion and code snippet stay exactly as the auditor wrote them."
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "The one exception is a detected secret: VibeAudit redacts it before it stores the finding."
      )
    ).toBeInTheDocument();
    expect(screen.getByText(/keep only findings the evidence supports\./)).toBeInTheDocument();
  });

  it("says when a finding is hidden", () => {
    render(<QualityReviewHelpPage />);

    expect(
      screen.getByText(
        /VibeAudit hides a finding when its rules find weak evidence and the reviewer does not verify it, or when the reviewer quotes the code that contradicts it\./
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/hides a weak finding/)).not.toBeInTheDocument();
  });
});

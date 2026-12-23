import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SourceLink } from "@/components/redesign/chrome/source-link";

describe("SourceLink", () => {
  it("links to the given source URL in a new tab, without an opener", () => {
    render(<SourceLink href="https://example.com/fork" />);

    const link = screen.getByRole("link", { name: "Source" });
    expect(link).toHaveAttribute("href", "https://example.com/fork");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("renders the AGPL notice as a footer", () => {
    render(<SourceLink href="https://example.com/fork" />);

    const footer = screen.getByRole("contentinfo");
    expect(footer).toHaveTextContent(
      "VibeAudit is free software under the AGPL-3.0 · Source"
    );
  });
});

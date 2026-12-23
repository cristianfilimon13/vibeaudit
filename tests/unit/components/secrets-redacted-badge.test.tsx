import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SecretsRedactedBadge } from "@/components/redesign/primitives/secrets-redacted-badge";

describe("SecretsRedactedBadge", () => {
  it("renders nothing when the count is zero", () => {
    const { container } = render(<SecretsRedactedBadge count={0} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing for a negative count", () => {
    const { container } = render(<SecretsRedactedBadge count={-1} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("uses the singular form for a single secret", () => {
    render(<SecretsRedactedBadge count={1} />);
    expect(
      screen.getByTestId("secrets-redacted-badge")
    ).toHaveTextContent("1 secret redacted before storage");
  });

  it("uses the plural form for multiple secrets", () => {
    render(<SecretsRedactedBadge count={3} />);
    expect(
      screen.getByTestId("secrets-redacted-badge")
    ).toHaveTextContent("3 secrets redacted before storage");
  });

  // A11y M-04: the explanation was a `title` on a badge no keyboard reaches,
  // and an aria-label on a non-interactive element is unreliable.
  it("puts the explanation in text a screen reader reads, not in an aria-label", () => {
    render(<SecretsRedactedBadge count={2} />);

    const badge = screen.getByTestId("secrets-redacted-badge");
    expect(badge).not.toHaveAttribute("aria-label");
    const note = within(badge).getByText(/VibeAudit redacts detected secrets/);
    expect(note).toHaveClass("sr-only");
    expect(note.textContent).toMatch(/^\. /);
    expect(badge).toHaveTextContent("2 secrets redacted before storage");
  });
});

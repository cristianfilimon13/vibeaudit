import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// A11y H-04: the expiry state is stated in words, not only by colour. The
// "soon" colour keeps 4.5:1 text in both themes.

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { AcceptedRiskCard } from "@/components/accepted-risks/accepted-risk-card";

const DAY = 24 * 60 * 60 * 1000;

function renderCard(expiresInDays: number | null) {
  return render(
    <AcceptedRiskCard
      projectId="proj-1"
      risk={{
        id: "r1",
        arId: "AR-1",
        title: "Legacy SQL",
        description: null,
        domains: ["SECURITY"],
        expiresAt:
          expiresInDays === null
            ? null
            : new Date(Date.now() + expiresInDays * DAY).toISOString(),
        createdAt: "2026-01-01T00:00:00.000Z",
      }}
      onUpdated={() => {}}
      onDeleted={() => {}}
    />
  );
}

describe("AcceptedRiskCard expiry line", () => {
  it("says Expires soon when the risk expires within 30 days", () => {
    renderCard(10);

    const line = screen.getByText(/^Expires soon:/);
    expect(line).toBeInTheDocument();
    expect(line).not.toHaveClass("text-yellow-600");
    expect(line).toHaveClass("text-amber-700", "dark:text-amber-400");
  });

  it("says Expires for a risk that is not close to its date", () => {
    renderCard(90);

    expect(screen.getByText(/^Expires:/)).toBeInTheDocument();
    expect(screen.queryByText(/Expires soon/)).not.toBeInTheDocument();
  });

  it("says Expired once the date has passed", () => {
    renderCard(-3);

    expect(screen.getByText(/^Expired:/)).toHaveTextContent("findings will be reopened");
    expect(screen.queryByText(/Expires soon/)).not.toBeInTheDocument();
  });

  it("shows no expiry line without a date", () => {
    renderCard(null);

    expect(screen.queryByText(/Expire/)).not.toBeInTheDocument();
  });
});

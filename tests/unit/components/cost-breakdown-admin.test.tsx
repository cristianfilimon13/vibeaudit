import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { CostBreakdownAdmin } from "@/components/audit/cost-breakdown-admin";

describe("<CostBreakdownAdmin />", () => {
  it("renders by-kind rows and lost-work memo row", () => {
    render(
      <CostBreakdownAdmin
        breakdown={{
          byKind: [
            { kind: "AUDIT", costUsd: 0.7, tokens: 90_000, calls: 2 },
            { kind: "RECONCILE_RESCAN", costUsd: 0.27, tokens: 30_000, calls: 1 },
          ],
          lostWork: { costUsd: 0.11, tokens: 6_000, calls: 1 },
        }}
      />
    );

    expect(screen.getByText("Audits")).toBeInTheDocument();
    expect(screen.getByText("Reconcile rescan")).toBeInTheDocument();
    expect(screen.getByText("Lost work (retries)")).toBeInTheDocument();
    expect(screen.getByText("Included in the categories above, not additive.")).toBeInTheDocument();
  });

  it("says no work was lost when no call was retried", () => {
    render(
      <CostBreakdownAdmin
        breakdown={{
          byKind: [{ kind: "AUDIT", costUsd: 0.7, tokens: 90_000, calls: 2 }],
          lostWork: { costUsd: 0, tokens: 0, calls: 0 },
        }}
      />
    );

    expect(screen.getByText("No work lost to retries.")).toBeInTheDocument();
    expect(screen.queryByText("Lost work (retries)")).not.toBeInTheDocument();
  });

  it("renders nothing when breakdown is absent", () => {
    const { container } = render(<CostBreakdownAdmin breakdown={undefined} />);
    expect(container.firstChild).toBeNull();
  });
});

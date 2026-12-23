import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SidebarSlotAudits } from "@/components/redesign/chrome/sidebar-slot-audits";
import type { SidebarAuditItem } from "@/lib/redesign/sidebar-types";

function audit(id: string, runNumber: number, extra: Partial<SidebarAuditItem> = {}): SidebarAuditItem {
  return {
    id,
    runNumber,
    grade: "B",
    score: 80,
    date: "2026-11-20T10:00:00.000Z",
    href: `/projects/alpha/runs/${id}`,
    ...extra,
  };
}

// A11y M-02: the active audit was styled only (and marked "NOW" in text).
// The links go to run pages and the slot shows on the compare page, so the
// active audit is the current item of the list (`true`), not the page.
describe("SidebarSlotAudits, current audit", () => {
  it("marks the audit that matches currentRunId as the current item", () => {
    render(
      <SidebarSlotAudits
        currentRunId="run-2"
        items={[audit("run-1", 1), audit("run-2", 2)]}
      />
    );

    const links = screen.getAllByRole("link");
    expect(links[0]).not.toHaveAttribute("aria-current");
    expect(links[1]).toHaveAttribute("aria-current", "true");
  });

  it("marks an audit flagged current, without a currentRunId", () => {
    render(<SidebarSlotAudits items={[audit("run-1", 1, { current: true }), audit("run-2", 2)]} />);

    const links = screen.getAllByRole("link");
    expect(links[0]).toHaveAttribute("aria-current", "true");
    expect(links[1]).not.toHaveAttribute("aria-current");
  });

  it("marks only the currentRunId audit when another audit is flagged current", () => {
    // The compare page flags the latest run and passes the picked run A.
    render(
      <SidebarSlotAudits
        currentRunId="run-2"
        items={[audit("run-1", 1, { current: true }), audit("run-2", 2)]}
      />
    );

    const links = screen.getAllByRole("link");
    expect(links[0]).not.toHaveAttribute("aria-current");
    expect(links[1]).toHaveAttribute("aria-current", "true");
  });
});

describe("SidebarSlotAudits, partial audit", () => {
  // An old payload can still carry the stored grade and score.
  it("shows the coverage in place of a stored grade and score", () => {
    render(
      <SidebarSlotAudits
        items={[
          audit("run-1", 1, {
            coverage: {
              basis: "plan",
              planned: 3,
              evaluated: 2,
              notEvaluated: [{ domain: "SECURITY", outcome: "FAILED" }],
              complete: false,
            },
          }),
          audit("run-2", 2),
        ]}
      />
    );

    const [partial, complete] = screen.getAllByRole("link");
    expect(partial).toHaveTextContent("Partial audit · 2 of 3 domains audited. Security failed.");
    expect(partial).not.toHaveTextContent("/100");
    expect(within(partial).queryByRole("img", { name: /^grade/i })).toBeNull();
    expect(complete).toHaveTextContent("80/100");
  });
});

describe("SidebarSlotAudits, loading", () => {
  it("announces the skeleton", () => {
    render(<SidebarSlotAudits />);

    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
  });
});

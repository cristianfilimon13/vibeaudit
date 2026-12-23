import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  SeverityBreakdown,
  SeverityLetterCounts,
  SeverityMiniBreakdown,
  gradedCount,
  severityLetter,
} from "@/components/redesign/primitives/severity-breakdown";

function column(container: HTMLElement, severity: string) {
  return container.querySelector<HTMLElement>(`[data-severity="${severity}"]`);
}

describe("gradedCount", () => {
  it("counts critical, high, medium and low, never info", () => {
    expect(gradedCount({ critical: 1, high: 2, medium: 3, low: 4, info: 50 })).toBe(10);
    expect(gradedCount({ CRITICAL: 2, LOW: 1, INFO: 9 })).toBe(3);
    expect(gradedCount(undefined)).toBe(0);
  });
});

describe("SeverityBreakdown", () => {
  it("sizes each column by its count", () => {
    const { container } = render(
      <SeverityBreakdown counts={{ critical: 2, high: 5, medium: 1, low: 3, info: 0 }} />
    );

    expect(column(container, "critical")?.style.flexGrow).toBe("2");
    expect(column(container, "high")?.style.flexGrow).toBe("5");
    expect(column(container, "medium")?.style.flexGrow).toBe("1");
    expect(column(container, "low")?.style.flexGrow).toBe("3");
  });

  it("shows the graded total and the info count apart", () => {
    render(<SeverityBreakdown counts={{ high: 12, medium: 67, low: 79, info: 14 }} />);

    expect(screen.getByText("158")).toBeInTheDocument();
    expect(screen.getByText("graded findings · 14 info")).toBeInTheDocument();
  });

  it("drops a severity with 0 findings from the bar and names it once", () => {
    const { container } = render(
      <SeverityBreakdown counts={{ critical: 0, high: 2, medium: 0, low: 4, info: 0 }} />
    );

    expect(column(container, "critical")).toBeNull();
    expect(column(container, "medium")).toBeNull();
    expect(screen.getByText("No critical or medium findings.")).toBeInTheDocument();
  });

  it("joins three zero severities with commas and a final or", () => {
    render(<SeverityBreakdown counts={{ critical: 0, high: 0, medium: 0, low: 4 }} />);

    expect(screen.getByText("No critical, high or medium findings.")).toBeInTheDocument();
  });

  it("shows no zero line when every severity has findings", () => {
    render(<SeverityBreakdown counts={{ critical: 1, high: 1, medium: 1, low: 1 }} />);

    expect(screen.queryByText(/^No .* findings\.$/)).not.toBeInTheDocument();
  });

  it("adds the info column only when there are info findings", () => {
    const { container, rerender } = render(
      <SeverityBreakdown counts={{ high: 2, low: 1, info: 0 }} />
    );
    expect(column(container, "info")).toBeNull();
    expect(screen.queryByText("not graded")).not.toBeInTheDocument();

    rerender(<SeverityBreakdown counts={{ high: 2, low: 1, info: 3 }} />);
    expect(column(container, "info")).not.toBeNull();
    expect(screen.getByText("not graded")).toBeInTheDocument();
  });

  it("shows an empty track when there are no graded findings", () => {
    const { container } = render(<SeverityBreakdown counts={{ info: 5 }} />);

    expect(screen.getByText("No graded findings.")).toBeInTheDocument();
    expect(screen.getByText("graded findings · 5 info")).toBeInTheDocument();
    expect(column(container, "low")).toBeNull();
    expect(column(container, "info")).not.toBeNull();
    // The zero line names only what is missing next to findings that exist.
    expect(screen.queryByText(/^No critical/)).not.toBeInTheDocument();
  });

  it("keeps a screen-reader summary of every non-zero severity", () => {
    render(<SeverityBreakdown counts={{ critical: 1, high: 0, low: 2, info: 1 }} />);

    expect(
      screen.getByText("1 critical finding, 2 low findings, 1 info finding")
    ).toHaveClass("sr-only");
  });

  // A wide screen with the sidebar open leaves a ~390px Section: the layout
  // must follow the component's own width, not the viewport.
  it("stacks by its own width, never by the viewport", () => {
    const { container } = render(
      <SeverityBreakdown counts={{ critical: 1, high: 1, medium: 1, low: 1, info: 1 }} />
    );

    expect(container.firstElementChild).toHaveClass("@container");
    expect(screen.getByTestId("severity-breakdown")).toHaveClass("@max-[480px]:flex-col");
    expect(container.innerHTML).not.toMatch(/(^|[\s"])(max-)?sm:/);
  });

  it("renders the footer only with a footerHref", () => {
    const counts = { high: 3, low: 1, info: 2 };
    const { rerender } = render(<SeverityBreakdown counts={counts} runLabel="Run #3" />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();

    rerender(
      <SeverityBreakdown counts={counts} footerHref="/projects/p/runs/r/findings" runLabel="Run #3" />
    );
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "/projects/p/runs/r/findings");
    expect(link).toHaveTextContent("View all findings");
    expect(link).toHaveTextContent("Run #3");
  });

  // The counts are the grade-bearing set (OPEN + RESOLVED), but the findings
  // page also lists FIXED, accepted-risk and false-positive findings. A number
  // in the footer would undercount that page, or read "View all 0 findings".
  it("puts no count in the footer, because the findings page lists every status", () => {
    render(<SeverityBreakdown counts={{}} footerHref="/projects/p/runs/r/findings" runLabel="Run #3" />);

    const link = screen.getByRole("link");
    expect(link).toHaveTextContent(/^View all findings/);
    expect(link.textContent).not.toMatch(/\d+ findings?/);
  });
});

describe("SeverityMiniBreakdown", () => {
  it("shows the graded total, the info count and one column per non-zero severity", () => {
    const { container } = render(
      <SeverityMiniBreakdown counts={{ critical: 0, high: 6, medium: 21, low: 18, info: 3 }} />
    );

    expect(screen.getByText("45")).toBeInTheDocument();
    expect(screen.getByText("graded · 3 info")).toBeInTheDocument();
    expect(column(container, "critical")).toBeNull();
    expect(column(container, "medium")?.style.flexGrow).toBe("21");
    expect(column(container, "info")).toHaveAttribute("title", "Info: 3 · not graded");
  });

  it("drops the info part and column when there is no info finding", () => {
    const { container } = render(<SeverityMiniBreakdown counts={{ low: 2 }} />);

    expect(screen.getByText("graded")).toBeInTheDocument();
    expect(column(container, "info")).toBeNull();
  });

  // A11y H-04: a count under a coloured segment named its severity only in a
  // hover `title`.
  it("names each column's severity in text under its segment", () => {
    const { container } = render(
      <SeverityMiniBreakdown counts={{ critical: 2, high: 6, medium: 21, low: 18, info: 3 }} />
    );

    const expected: Record<string, [string, string]> = {
      critical: ["Crit", "2"],
      high: ["High", "6"],
      medium: ["Med", "21"],
      low: ["Low", "18"],
      info: ["Info", "3"],
    };
    for (const [severity, [label, count]] of Object.entries(expected)) {
      const cell = column(container, severity);
      expect(cell).toHaveTextContent(`${label}${count}`);
      expect(within(cell!).getByText(label)).toHaveClass("font-mono", "text-muted-foreground");
    }
  });

  it("keeps the screen-reader summary and hides the labelled cells from it", () => {
    render(<SeverityMiniBreakdown counts={{ high: 6, info: 3 }} />);

    expect(screen.getByText("6 high findings, 3 info findings")).toHaveClass("sr-only");
    expect(screen.getByTestId("severity-mini-breakdown").querySelector('[aria-hidden="true"]')).not.toBeNull();
  });
});

describe("SeverityLetterCounts", () => {
  it("lists the non-zero graded counts worst first, as letter and count", () => {
    render(<SeverityLetterCounts counts={{ critical: 2, high: 0, medium: 1, low: 4, info: 9 }} />);

    expect(screen.getByText("C2 M1 L4")).toHaveAttribute("aria-hidden", "true");
  });

  it("renders nothing when no graded finding exists", () => {
    const { container } = render(<SeverityLetterCounts counts={{ info: 3 }} />);

    expect(container).toBeEmptyDOMElement();
  });
});

describe("severityLetter", () => {
  it("has one letter per severity", () => {
    expect(severityLetter).toEqual({ critical: "C", high: "H", medium: "M", low: "L", info: "I" });
  });
});

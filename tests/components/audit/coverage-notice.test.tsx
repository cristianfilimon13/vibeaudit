import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { CoverageNotice } from "@/components/audit/coverage-notice";
import type { RunCoverage } from "@/lib/audit/coverage-message";

const PARTIAL: RunCoverage = {
  basis: "plan",
  planned: 16,
  evaluated: 14,
  notEvaluated: [
    { domain: "DEVOPS", outcome: "FAILED" },
    { domain: "TESTING", outcome: "MISSING" },
  ],
  complete: false,
};
const MESSAGE =
  "Partial audit · 14 of 16 domains audited. DevOps failed. Testing has no result.";

const hrefFor = (domain: string) => `/runs/r1/domains/${domain.toLowerCase()}`;

describe("CoverageNotice", () => {
  it.each([
    ["is absent", undefined],
    ["is null", null],
    [
      "is complete",
      { basis: "plan", planned: 16, evaluated: 16, notEvaluated: [], complete: true } as RunCoverage,
    ],
  ])("renders nothing when the coverage %s", (_label, coverage) => {
    const { container } = render(<CoverageNotice coverage={coverage} hrefFor={hrefFor} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("says how much was audited and what is left, without links by default", () => {
    render(<CoverageNotice coverage={PARTIAL} className="mt-3" />);

    const text = screen.getByText(MESSAGE);
    expect(text.closest(".mt-3")).not.toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("links each domain that was not audited, by its label", () => {
    render(<CoverageNotice coverage={PARTIAL} hrefFor={hrefFor} />);

    const list = screen.getByRole("list", { name: "Domains that were not audited" });
    expect(
      within(list)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")])
    ).toEqual([
      ["DevOps", "/runs/r1/domains/devops"],
      ["Testing", "/runs/r1/domains/testing"],
    ]);
  });

  it("links every domain, also the ones the sentence only counts", () => {
    const domains = ["SECURITY", "TESTING", "CODE_QUALITY", "DEVOPS", "LOGGING"] as const;
    render(
      <CoverageNotice
        coverage={{
          ...PARTIAL,
          evaluated: 11,
          notEvaluated: domains.map((domain) => ({ domain, outcome: "MISSING" })),
        }}
        hrefFor={hrefFor}
      />
    );

    expect(screen.getByText(/and 2 more were not audited\.$/)).toBeInTheDocument();
    expect(screen.getAllByRole("link")).toHaveLength(5);
  });
});

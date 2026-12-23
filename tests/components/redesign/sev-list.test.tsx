import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SevList } from "@/components/redesign/primitives/sev-list";

describe("SevList", () => {
  it("renders the 4 scored severities and the info chip", () => {
    render(
      <SevList
        counts={{ critical: 2, high: 5, medium: 3, low: 1, info: 0 }}
      />
    );
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  it("applies opacity-40 to zero scored severities only", () => {
    const { container } = render(
      <SevList counts={{ critical: 0, high: 1, medium: 0, low: 0, info: 0 }} />
    );
    const dimmed = container.querySelectorAll(".opacity-40");
    // critical, medium, low → 3 dimmed
    expect(dimmed.length).toBe(3);
  });

  it("does not dim non-zero counts", () => {
    render(
      <SevList counts={{ critical: 7, high: 7, medium: 7, low: 7, info: 7 }} />
    );
    const sevens = screen.getAllByText("7");
    sevens.forEach((el) => {
      expect(el.closest(".opacity-40")).toBeNull();
    });
  });
});

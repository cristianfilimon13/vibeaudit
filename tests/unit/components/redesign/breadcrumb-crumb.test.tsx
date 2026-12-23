import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BreadcrumbCrumb } from "@/components/redesign/primitives/breadcrumb-crumb";

describe("BreadcrumbCrumb", () => {
  it("renders children", () => {
    render(<BreadcrumbCrumb>main</BreadcrumbCrumb>);
    expect(screen.getByText("main")).toBeInTheDocument();
  });

  it("renders a pulsing dot only for pulse variant", () => {
    const { container, rerender } = render(<BreadcrumbCrumb>x</BreadcrumbCrumb>);
    expect(container.querySelectorAll("span > span")).toHaveLength(0);

    rerender(<BreadcrumbCrumb variant="pulse">live</BreadcrumbCrumb>);
    const dot = container.querySelector("span > span");
    expect(dot).not.toBeNull();
    expect(dot?.className).toContain("rounded-full");
  });

  it("applies branch styling", () => {
    const { container } = render(<BreadcrumbCrumb variant="branch">main</BreadcrumbCrumb>);
    const crumb = container.firstChild as HTMLElement;
    expect(crumb.className).toContain("bg-ink-100");
  });

  it("applies new variant amber palette", () => {
    const { container } = render(<BreadcrumbCrumb variant="new">NEW</BreadcrumbCrumb>);
    expect((container.firstChild as HTMLElement).className).toContain("amber");
  });
});

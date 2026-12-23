import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { BreadcrumbCrumb } from "@/components/redesign/primitives/breadcrumb-crumb";

describe("BreadcrumbCrumb", () => {
  it("renders children text", () => {
    render(<BreadcrumbCrumb>Dashboard</BreadcrumbCrumb>);
    expect(screen.getByText("Dashboard")).toBeInTheDocument();
  });

  it("applies default variant classes", () => {
    const { container } = render(<BreadcrumbCrumb>x</BreadcrumbCrumb>);
    const el = container.firstChild as HTMLElement;
    expect(el.className).toContain("font-mono");
    expect(el.className).toContain("rounded-[6px]");
  });

  it("applies active variant amber background", () => {
    const { container } = render(
      <BreadcrumbCrumb variant="active">x</BreadcrumbCrumb>
    );
    const el = container.firstChild as HTMLElement;
    expect(el.className).toContain("bg-amber-500");
  });

  it("renders pulse dot for pulse variant", () => {
    const { container } = render(
      <BreadcrumbCrumb variant="pulse">recording</BreadcrumbCrumb>
    );
    const dot = container.querySelector(".bg-amber-500.rounded-full");
    expect(dot).not.toBeNull();
  });

  it("does not render pulse dot for non-pulse variants", () => {
    const { container } = render(<BreadcrumbCrumb>x</BreadcrumbCrumb>);
    expect(container.querySelector(".bg-amber-500.rounded-full")).toBeNull();
  });

  it("applies new variant amber background", () => {
    const { container } = render(<BreadcrumbCrumb variant="new">x</BreadcrumbCrumb>);
    expect((container.firstChild as HTMLElement).className).toContain("bg-amber-500");
  });
});

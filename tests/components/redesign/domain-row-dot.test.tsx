import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  DomainRowDot,
  type DomainRowDotGrade,
} from "@/components/redesign/primitives/domain-row-dot";

function dotClass(grade: DomainRowDotGrade) {
  const { container } = render(<DomainRowDot grade={grade} />);
  return container.firstChild as HTMLElement;
}

describe("DomainRowDot", () => {
  it("maps grade A → bg-grade-a", () => {
    expect(dotClass("A").className).toContain("bg-grade-a");
  });

  it("maps grade F → bg-grade-f", () => {
    expect(dotClass("F").className).toContain("bg-grade-f");
  });

  it("falls back to bg-ink-300 when grade is null", () => {
    expect(dotClass(null).className).toContain("bg-ink-300");
  });

  it("normalizes lowercase grade", () => {
    const el = dotClass("b" as DomainRowDotGrade);
    expect(el.className).toContain("bg-grade-b");
  });

  it("falls back to bg-ink-300 for unknown grade letters", () => {
    const el = dotClass("G" as DomainRowDotGrade);
    expect(el.className).toContain("bg-ink-300");
  });

  it("has aria-hidden", () => {
    const el = dotClass("A");
    expect(el).toHaveAttribute("aria-hidden");
  });
});

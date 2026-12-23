import { afterEach, describe, expect, it, vi } from "vitest";

import { scrollBehavior } from "@/lib/reduced-motion";

function mockReducedMotion(reduce: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: reduce && query === "(prefers-reduced-motion: reduce)",
      media: query,
    }))
  );
}

// A11y L-01 (2026-11-28 audit): a JS `scrollIntoView({ behavior: "smooth" })`
// ignores the CSS reduced-motion rule, so the caller must pick the behaviour.
describe("scrollBehavior", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns auto when the user asks for reduced motion", () => {
    mockReducedMotion(true);
    expect(scrollBehavior()).toBe("auto");
  });

  it("returns smooth otherwise", () => {
    mockReducedMotion(false);
    expect(scrollBehavior()).toBe("smooth");
  });

  it("returns smooth when matchMedia is not available", () => {
    vi.stubGlobal("matchMedia", undefined);
    expect(scrollBehavior()).toBe("smooth");
  });
});

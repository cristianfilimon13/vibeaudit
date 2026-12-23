import { describe, it, expect } from "vitest";
import { SEVERITY_STYLES, SEVERITY_ORDER } from "@/lib/severity-styles";

describe("SEVERITY_STYLES", () => {
  it("contains all 5 severity levels", () => {
    expect(Object.keys(SEVERITY_STYLES)).toHaveLength(5);
    expect(SEVERITY_STYLES).toHaveProperty("CRITICAL");
    expect(SEVERITY_STYLES).toHaveProperty("HIGH");
    expect(SEVERITY_STYLES).toHaveProperty("MEDIUM");
    expect(SEVERITY_STYLES).toHaveProperty("LOW");
    expect(SEVERITY_STYLES).toHaveProperty("INFO");
  });

  it("every style string is non-empty and contains bg- class", () => {
    for (const [severity, style] of Object.entries(SEVERITY_STYLES)) {
      expect(style, `${severity} style is empty`).toBeTruthy();
      expect(style, `${severity} missing bg- class`).toContain("bg-");
    }
  });

  it("every style has dark mode variant", () => {
    for (const [severity, style] of Object.entries(SEVERITY_STYLES)) {
      expect(style, `${severity} missing dark: variant`).toContain("dark:");
    }
  });
});

describe("SEVERITY_ORDER", () => {
  it("has 5 entries", () => {
    expect(SEVERITY_ORDER).toHaveLength(5);
  });

  it("is ordered from most to least severe", () => {
    expect(SEVERITY_ORDER).toEqual([
      "CRITICAL",
      "HIGH",
      "MEDIUM",
      "LOW",
      "INFO",
    ]);
  });

  it("matches SEVERITY_STYLES keys", () => {
    expect([...SEVERITY_ORDER].sort()).toEqual(
      Object.keys(SEVERITY_STYLES).sort()
    );
  });
});

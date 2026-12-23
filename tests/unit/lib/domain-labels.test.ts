import { describe, it, expect } from "vitest";
import { DOMAIN_META, DOMAIN_ORDER } from "@/lib/domain-labels";

describe("DOMAIN_META", () => {
  it("contains exactly 16 domains", () => {
    expect(Object.keys(DOMAIN_META)).toHaveLength(16);
  });

  it("contains all expected audit domains", () => {
    const expectedDomains = [
      "SECURITY",
      "ARCHITECTURE",
      "PERFORMANCE",
      "TESTING",
      "BUSINESS_RULES",
      "DEPENDENCIES",
      "DEVOPS",
      "CODE_QUALITY",
      "API_DOCUMENTATION",
      "INTEGRATIONS",
      "LOGGING",
      "SYSTEM_GUIDE",
      "ACCESSIBILITY",
      "ERROR_HANDLING",
      "DATA_MANAGEMENT",
      "SCALABILITY",
    ];
    expect(Object.keys(DOMAIN_META)).toEqual(
      expect.arrayContaining(expectedDomains)
    );
  });

  it("every domain has a short label and a display label", () => {
    for (const [domain, meta] of Object.entries(DOMAIN_META)) {
      expect(meta.short, `${domain} missing short`).toBeTruthy();
      expect(meta.label, `${domain} missing label`).toBeTruthy();
    }
  });

  it("short labels are 3-4 characters", () => {
    for (const [domain, meta] of Object.entries(DOMAIN_META)) {
      expect(
        meta.short.length,
        `${domain} short "${meta.short}" is ${meta.short.length} chars`
      ).toBeGreaterThanOrEqual(3);
      expect(
        meta.short.length,
        `${domain} short "${meta.short}" is ${meta.short.length} chars`
      ).toBeLessThanOrEqual(4);
    }
  });

  it("short labels are unique", () => {
    const shorts = Object.values(DOMAIN_META).map((m) => m.short);
    expect(new Set(shorts).size).toBe(shorts.length);
  });
});

describe("DOMAIN_ORDER", () => {
  it("has 16 entries", () => {
    expect(DOMAIN_ORDER).toHaveLength(16);
  });

  it("matches DOMAIN_META keys", () => {
    expect(DOMAIN_ORDER).toEqual(Object.keys(DOMAIN_META));
  });
});

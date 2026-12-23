import { describe, expect, it } from "vitest";

import { AuditDomain } from "@/generated/prisma";
import { DOMAIN_META, DOMAIN_ORDER } from "@/lib/domain-labels";
import { allowedCategoriesFor } from "@/lib/audit/taxonomy";

describe("DOMAIN_ORDER", () => {
  it("has exactly the 16 audit domains, with no duplicate", () => {
    expect(DOMAIN_ORDER).toHaveLength(16);
    expect(new Set(DOMAIN_ORDER).size).toBe(16);
  });

  it("covers every AuditDomain enum value — the enum holds the 16 domains only", () => {
    const allEnumValues = Object.values(AuditDomain);
    expect(allEnumValues).toHaveLength(16);
    expect(new Set(DOMAIN_ORDER)).toEqual(new Set<string>(allEnumValues));
  });
});

describe("allowedCategoriesFor", () => {
  it("returns just the domain itself", () => {
    expect(allowedCategoriesFor(AuditDomain.TESTING)).toEqual([AuditDomain.TESTING]);
  });
});

describe("DOMAIN_META / DOMAIN_ORDER integration", () => {
  it("DOMAIN_META has an entry for all 16 enum values", () => {
    const allEnumValues = Object.values(AuditDomain);
    expect(allEnumValues).toHaveLength(16);
    for (const domain of allEnumValues) {
      expect(DOMAIN_META[domain], `DOMAIN_META missing ${domain}`).toBeDefined();
    }
  });
});

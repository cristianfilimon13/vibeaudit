import { describe, expect, it } from "vitest";

import { stripPreamble } from "@/lib/audit/refinement/rules/format/strip-preamble";

describe("stripPreamble", () => {
  it("strips LLM preamble and keeps the report body", () => {
    const input = `Now I have enough information to write the final audit.

---
grade: B
---

# Security Audit Report`;

    expect(stripPreamble(input)).toBe(`---
grade: B
---

# Security Audit Report`);
  });

  it("leaves normal reports untouched", () => {
    const input = `---
grade: A
---

# Security Audit Report`;

    expect(stripPreamble(input)).toBe(input);
  });
});

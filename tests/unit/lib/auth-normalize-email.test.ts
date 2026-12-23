import { describe, expect, it } from "vitest";

import { normalizeEmail } from "@/lib/auth/normalize-email";

describe("normalizeEmail", () => {
  it("normalizes email addresses consistently", () => {
    expect(normalizeEmail(" USER@example.COM ")).toBe("user@example.com");
  });

  it("leaves an already-normalized address unchanged", () => {
    expect(normalizeEmail("user@example.com")).toBe("user@example.com");
  });
});

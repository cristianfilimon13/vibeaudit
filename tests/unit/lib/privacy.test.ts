import { createHash } from "crypto";
import { describe, expect, it } from "vitest";

import { hashEmailForLogs } from "@/lib/privacy";

describe("hashEmailForLogs", () => {
  it("returns the first 12 hex chars of the SHA-256 of the address", () => {
    const expected = createHash("sha256").update("john.doe@example.com").digest("hex").slice(0, 12);
    expect(hashEmailForLogs("john.doe@example.com")).toBe(expected);
    expect(hashEmailForLogs("john.doe@example.com")).toMatch(/^[0-9a-f]{12}$/);
  });

  it("is stable for the same address, so log lines correlate", () => {
    expect(hashEmailForLogs("a@example.com")).toBe(hashEmailForLogs("a@example.com"));
  });

  it("differs between addresses", () => {
    expect(hashEmailForLogs("a@example.com")).not.toBe(hashEmailForLogs("b@example.com"));
  });

  it("never contains the raw address or its local part", () => {
    const hashed = hashEmailForLogs("john.doe@example.com");
    expect(hashed).not.toContain("john");
    expect(hashed).not.toContain("example.com");
  });
});

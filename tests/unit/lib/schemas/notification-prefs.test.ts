import { describe, expect, it } from "vitest";

import { notificationPrefsPatchSchema } from "@/lib/schemas/notification-prefs";

describe("notificationPrefsPatchSchema", () => {
  it("accepts each notification preference key", () => {
    expect(
      notificationPrefsPatchSchema.safeParse({
        emailOnRunComplete: false,
        emailOnRunFailed: false,
        emailOnSourceDisconnected: false,
      }).success
    ).toBe(true);
  });

  it("accepts source disconnect emails as a single-field patch", () => {
    expect(
      notificationPrefsPatchSchema.safeParse({
        emailOnSourceDisconnected: false,
      }).success
    ).toBe(true);
  });

  it("rejects empty and unknown preference patches", () => {
    expect(notificationPrefsPatchSchema.safeParse({}).success).toBe(false);
    expect(
      notificationPrefsPatchSchema.safeParse({ unknown: false }).success
    ).toBe(false);
  });
});

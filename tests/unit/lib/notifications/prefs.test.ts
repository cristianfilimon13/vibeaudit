import { describe, expect, it } from "vitest";
import {
  defaultNotificationPrefs,
  getEffectivePrefs,
  mergePrefs,
} from "@/lib/notifications/prefs";

// A preference that had no sender and left the schema. Stored rows may still
// carry it.
const RETIRED_KEY = "weeklyDigest";

describe("notification prefs", () => {
  it("uses defaults when prefs are null", () => {
    expect(getEffectivePrefs({ notificationPrefs: null })).toEqual(
      defaultNotificationPrefs
    );
  });

  it("merges partial stored prefs with defaults", () => {
    expect(
      getEffectivePrefs({
        notificationPrefs: { emailOnRunComplete: false },
      })
    ).toEqual({
      emailOnRunComplete: false,
      emailOnRunFailed: true,
      emailOnSourceDisconnected: true,
    });
  });

  it("merges patch over current prefs", () => {
    expect(
      mergePrefs(
        { emailOnRunComplete: false, emailOnSourceDisconnected: false },
        { emailOnRunFailed: false }
      )
    ).toEqual({
      emailOnRunComplete: false,
      emailOnRunFailed: false,
      emailOnSourceDisconnected: false,
    });
  });

  it("ignores unknown or wrongly typed values", () => {
    expect(
      getEffectivePrefs({
        notificationPrefs: {
          emailOnRunComplete: "nope",
          emailOnRunFailed: false,
          extra: true,
        },
      })
    ).toEqual({
      emailOnRunComplete: true,
      emailOnRunFailed: false,
      emailOnSourceDisconnected: true,
    });
  });

  it("leaves a retired key in the stored prefs out of the effective prefs", () => {
    const prefs = getEffectivePrefs({
      notificationPrefs: { emailOnRunComplete: false, [RETIRED_KEY]: true },
    });

    expect(prefs).not.toHaveProperty(RETIRED_KEY);
    expect(prefs).toEqual({
      emailOnRunComplete: false,
      emailOnRunFailed: true,
      emailOnSourceDisconnected: true,
    });
  });
});

import { describe, expect, it } from "vitest";
import { formatRunDate } from "@/lib/redesign/format";

describe("formatRunDate", () => {
  it("formats Romanian abbreviated months without trailing dot", () => {
    expect(formatRunDate("2025-12-20T00:00:00.000Z", 14)).toBe(
      "Run #14 · 20 dec 2025"
    );
    expect(formatRunDate("2025-01-03T00:00:00.000Z")).toBe("3 ian 2025");
  });

  it("renders all 12 Romanian months in lowercase abbreviated form", () => {
    const expected = ["ian", "feb", "mar", "apr", "mai", "iun", "iul", "aug", "sept", "oct", "nov", "dec"];
    for (let monthIndex = 0; monthIndex < 12; monthIndex++) {
      const iso = `2025-${String(monthIndex + 1).padStart(2, "0")}-15T00:00:00.000Z`;
      const result = formatRunDate(iso);
      expect(result).toContain(expected[monthIndex]);
      expect(result).not.toMatch(/\./); // no trailing dot
      expect(result).toBe(result.toLowerCase().replace(/run #\d+/i, (m) => m));
    }
  });

  it("omits run prefix when runNumber is undefined", () => {
    expect(formatRunDate("2025-06-01T00:00:00.000Z")).toBe("1 iun 2025");
  });

  it("includes run prefix for numeric or string runNumber", () => {
    expect(formatRunDate("2025-06-01T00:00:00.000Z", 8)).toBe("Run #8 · 1 iun 2025");
    expect(formatRunDate("2025-06-01T00:00:00.000Z", "9")).toBe("Run #9 · 1 iun 2025");
  });

  it("accepts Date and number inputs", () => {
    const date = new Date("2025-03-10T00:00:00.000Z");
    expect(formatRunDate(date)).toBe("10 mar 2025");
    expect(formatRunDate(date.getTime())).toBe("10 mar 2025");
  });
});

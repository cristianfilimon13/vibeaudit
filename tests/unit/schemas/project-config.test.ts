import { describe, it, expect } from "vitest";
import {
  parseProjectConfig,
  projectConfigSchema,
} from "@/lib/schemas/project-config";

describe("parseProjectConfig", () => {
  it("returns {} for null (no throw)", () => {
    expect(parseProjectConfig(null)).toEqual({});
  });

  it("returns {} for malformed / non-object input (no throw)", () => {
    expect(parseProjectConfig("nope")).toEqual({});
    expect(parseProjectConfig(42)).toEqual({});
    expect(parseProjectConfig(undefined)).toEqual({});
  });

  it("parses a valid detected-phases config", () => {
    const config = {
      auditPhases: {
        phases: [["SECURITY"], ["PERFORMANCE", "TESTING"]],
        detectedAt: "2026-06-22T00:00:00.000Z",
      },
    };
    const parsed = parseProjectConfig(config);
    expect(parsed.auditPhases?.phases).toEqual([
      ["SECURITY"],
      ["PERFORMANCE", "TESTING"],
    ]);
  });

  it("drops a malformed auditPhases shape to {} rather than throwing", () => {
    // auditPhases is the legacy/illustrative AuditDomain[][] shape, which is NOT
    // the real { phases, detectedAt } object — must fail safe to {}.
    expect(parseProjectConfig({ auditPhases: [["SECURITY"]] })).toEqual({});
  });

  it("passes through unknown keys (.passthrough)", () => {
    const parsed = parseProjectConfig({ unknownKey: true, another: 1 });
    expect(parsed).toMatchObject({ unknownKey: true, another: 1 });
  });

  it("rejects unknown domains in phases", () => {
    const result = projectConfigSchema.safeParse({
      auditPhases: { phases: [["NOT_A_DOMAIN"]], detectedAt: "x" },
    });
    expect(result.success).toBe(false);
  });
});

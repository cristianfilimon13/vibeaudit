import { beforeEach, describe, expect, it, vi } from "vitest";

describe("audit model helpers", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    delete process.env.AUDIT_MODEL;
    delete process.env.AUDIT_QUALITY_MODEL;
  });

  it("returns the default models when env overrides are absent", async () => {
    const { DEFAULT_CLAUDE_MODEL, getAuditModel, getQualityModel } = await import(
      "@/lib/audit/models"
    );

    expect(DEFAULT_CLAUDE_MODEL).toBe("claude-sonnet-4-6");
    expect(getAuditModel()).toBe("claude-sonnet-4-6");
    expect(getQualityModel()).toBe("claude-sonnet-4-6");
  });

  it("respects AUDIT_MODEL and AUDIT_QUALITY_MODEL overrides", async () => {
    process.env.AUDIT_MODEL = "claude-audit-test";
    process.env.AUDIT_QUALITY_MODEL = "claude-quality-test";

    const { getAuditModel, getQualityModel } = await import("@/lib/audit/models");

    expect(getAuditModel()).toBe("claude-audit-test");
    expect(getQualityModel()).toBe("claude-quality-test");
  });
});

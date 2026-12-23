import { describe, expect, it } from "vitest";

import { crossDomainFingerprintRule } from "@/lib/audit/refinement/rules/dedupe/cross-domain-fingerprint";
import { buildContext, buildFinding } from "../test-helpers";

describe("crossDomainFingerprintRule", () => {
  it("keeps the stronger finding as primary and hides duplicates", async () => {
    const primary = buildFinding({
      id: "security-finding",
      domain: "SECURITY",
      severity: "HIGH",
      title: "Missing CSP header",
      description: "A longer explanation of the same missing header issue.",
      filePath: "src/app.ts",
      lineNumber: 20,
    });
    const duplicate = buildFinding({
      id: "performance-finding",
      auditResultId: "result-2",
      domain: "PERFORMANCE",
      severity: "HIGH",
      title: "Missing CSP header",
      description: "Short note.",
      filePath: "src/app.ts",
      lineNumber: 20,
    });

    const ctx = buildContext({ findings: [primary, duplicate] });

    const outcome = await crossDomainFingerprintRule.run(ctx);

    expect(outcome.findingsTouched).toBe(1);
    expect(ctx.findings[0]?.duplicateGroupKey).toBeTruthy();
    expect(ctx.findings[0]?.duplicateGroupKey).toBe(ctx.findings[1]?.duplicateGroupKey);
    expect(ctx.findings[1]?.duplicateOfId).toBe("security-finding");
    expect(ctx.findings[1]?.visibleInReport).toBe(false);
    expect(ctx.findings[1]?.qualityStatus).toBe("DUPLICATE");
    expect(ctx.telemetry.findingsDuplicateCrossDomain).toBe(1);
  });
});

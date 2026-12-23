import { describe, expect, it } from "vitest";

import { hideContradictedRule } from "@/lib/audit/refinement/rules/visibility/hide-contradicted";
import { hideWeakEvidenceRule } from "@/lib/audit/refinement/rules/visibility/hide-weak-evidence";
import { keepRedactedRule } from "@/lib/audit/refinement/rules/visibility/keep-redacted";
import { keepVerifiedRule } from "@/lib/audit/refinement/rules/visibility/keep-verified";
import { buildContext, buildFinding } from "../test-helpers";

describe("visibility refinement rules", () => {
  it("hides contradicted findings even when they are accepted risks", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({
          acceptedRiskId: "risk-1",
          qualityStatus: "CONTRADICTED",
          visibleInReport: true,
        }),
      ],
    });

    await hideContradictedRule.run(ctx);

    expect(ctx.findings[0]?.visibleInReport).toBe(false);
  });

  it("hides weak evidence findings in v1", async () => {
    const ctx = buildContext({
      findings: [buildFinding({ qualityStatus: "WEAK_EVIDENCE", visibleInReport: true })],
    });

    await hideWeakEvidenceRule.run(ctx);

    expect(ctx.findings[0]?.visibleInReport).toBe(false);
  });

  it("keeps redacted findings visible and marks them as redacted", async () => {
    const ctx = buildContext({
      findings: [buildFinding({ redactionApplied: true, visibleInReport: false })],
    });

    await keepRedactedRule.run(ctx);

    expect(ctx.findings[0]?.visibleInReport).toBe(true);
    expect(ctx.findings[0]?.qualityStatus).toBe("REDACTED");
  });

  // REGRESSION (C1 from epic review): keep_redacted must not resurrect a
  // finding that the deterministic phase already invalidated. "CONTRADICTED wins"
  // is an explicit edge case in the epic.
  it("does NOT resurrect CONTRADICTED findings even when redactionApplied", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({
          redactionApplied: true,
          qualityStatus: "CONTRADICTED",
          visibleInReport: false,
        }),
      ],
    });

    await keepRedactedRule.run(ctx);

    expect(ctx.findings[0]?.qualityStatus).toBe("CONTRADICTED");
    expect(ctx.findings[0]?.visibleInReport).toBe(false);
  });

  it("does NOT resurrect WEAK_EVIDENCE findings even when redactionApplied", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({
          redactionApplied: true,
          qualityStatus: "WEAK_EVIDENCE",
          visibleInReport: false,
        }),
      ],
    });

    await keepRedactedRule.run(ctx);

    expect(ctx.findings[0]?.qualityStatus).toBe("WEAK_EVIDENCE");
    expect(ctx.findings[0]?.visibleInReport).toBe(false);
  });

  // REGRESSION (M20): keep_verified must hand redacted findings off to
  // keep_redacted instead of relabeling them VERIFIED.
  it("keep_verified skips redacted findings", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({
          redactionApplied: true,
          qualityStatus: null,
          visibleInReport: false,
        }),
      ],
    });

    await keepVerifiedRule.run(ctx);

    // Was null, stays null (or whatever keep_redacted decides afterward).
    expect(ctx.findings[0]?.qualityStatus).toBeNull();
  });

  it("marks non-duplicate findings as verified and leaves duplicates hidden", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({ id: "primary", duplicateOfId: null, visibleInReport: false }),
        buildFinding({
          id: "duplicate",
          duplicateOfId: "primary",
          visibleInReport: false,
          auditResultId: "result-2",
        }),
      ],
    });

    await keepVerifiedRule.run(ctx);

    expect(ctx.findings[0]?.qualityStatus).toBe("VERIFIED");
    expect(ctx.findings[0]?.visibleInReport).toBe(true);
    expect(ctx.findings[1]?.visibleInReport).toBe(false);
    expect(ctx.findings[1]?.qualityStatus).toBeNull();
  });
});

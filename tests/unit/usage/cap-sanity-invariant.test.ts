import { describe, expect, it } from "vitest";

import {
  DEFAULT_AUDIT_DOMAIN_COUNT,
  estimateJobCost,
} from "@/lib/usage/enforce";

// MIN-3: the comment above DEFAULT_AUDIT_DOMAIN_COUNT in enforce.ts asserts a
// project on the example cap can still auto-start its first full run:
//   AUDIT_FULL (16 domains) + reviewer budget ≤ the example cap.
// That math lived only in a comment, so a pricing/token change could silently
// break it. This recomputes it from the real constants and fails CI if the
// invariant breaks. A new project has no cap by default; the $10 here is the
// example value of DEFAULT_PROJECT_CAP_USD in .env.example and SELF-HOSTING.md.
// The reviewer budget mirrors the env.ts default (AUDIT_REFINEMENT_REVIEWER_BUDGET_USD 0.5).
const EXAMPLE_PROJECT_CAP_USD = 10;
const DEFAULT_REVIEWER_BUDGET_USD = 0.5;

describe("cost-cap sanity invariant (MIN-3)", () => {
  it("a project on the example cap can afford a full audit + reviewer overhead", () => {
    const auditCost = Number(
      estimateJobCost("AUDIT_FULL", { domainCount: DEFAULT_AUDIT_DOMAIN_COUNT })
    );
    const total = auditCost + DEFAULT_REVIEWER_BUDGET_USD;

    expect(total).toBeLessThanOrEqual(EXAMPLE_PROJECT_CAP_USD);
  });
});

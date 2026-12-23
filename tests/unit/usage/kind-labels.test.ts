import { describe, expect, it } from "vitest";

import { kindLabel } from "@/lib/usage/kind-labels";

describe("kindLabel", () => {
  it("returns labels for all known usage kinds", () => {
    expect(kindLabel("AUDIT")).toBe("Audits");
    expect(kindLabel("PROMPT_GENERATION")).toBe("Prompt generation");
    expect(kindLabel("PROMPT_ADAPTATION")).toBe("Prompt adaptation");
    expect(kindLabel("REFINEMENT_REVIEWER")).toBe("Refinement reviewer");
    expect(kindLabel("RECONCILE_MATCH")).toBe("Reconcile match");
    expect(kindLabel("DOMAIN_MATCH")).toBe("Domain finding match");
    expect(kindLabel("RECONCILE_RESCAN")).toBe("Reconcile rescan");
    expect(kindLabel("PHASE_DETECT")).toBe("Phase detect");
    expect(kindLabel("OTHER")).toBe("Other");
  });

  it("falls back to the raw kind string for unknown kinds", () => {
    expect(kindLabel("FUTURE_KIND")).toBe("FUTURE_KIND");
  });
});

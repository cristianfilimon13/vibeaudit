import { describe, expect, it } from "vitest";

import { renderRunCompleteEmail } from "@/lib/notifications/templates/run-complete";

describe("run complete email disclaimer", () => {
  it("renders no disclaimer for completed refinement", () => {
    const email = renderRunCompleteEmail({
      projectName: "Repo",
      runNumber: 3,
      grade: "B",
      score: 82,
      coverageMessage: null,
      dashboardUrl: "https://app.vibeaudit.test/runs/3",
    });

    expect(email.html).not.toContain("quality review was partial");
    expect(email.html).not.toContain("quality review could not run");
  });

  it("renders the partial disclaimer with counts", () => {
    const email = renderRunCompleteEmail({
      projectName: "Repo",
      runNumber: 3,
      grade: "B",
      score: 82,
      coverageMessage: null,
      dashboardUrl: "https://app.vibeaudit.test/runs/3",
      refinementDisclaimer: {
        kind: "partial",
        reviewedCount: 4,
        totalCount: 7,
        helpUrl: "https://app.vibeaudit.test/help/quality-review",
      },
    });

    expect(email.html).toContain(
      "Note: quality review was partial for this run"
    );
    expect(email.html).toContain("4 of 7 findings reviewed");
    expect(email.html).toContain("Learn more about quality review");
  });

  it("renders the failed disclaimer", () => {
    const email = renderRunCompleteEmail({
      projectName: "Repo",
      runNumber: 3,
      grade: "B",
      score: 82,
      coverageMessage: null,
      dashboardUrl: "https://app.vibeaudit.test/runs/3",
      refinementDisclaimer: {
        kind: "failed",
        helpUrl: "https://app.vibeaudit.test/help/quality-review",
      },
    });

    expect(email.html).toContain(
      "Note: quality review could not run for this audit. Findings are shown as produced by the audit engine."
    );
  });

  it.each([
    [
      { kind: "partial" as const, reviewedCount: 4, totalCount: 7 },
      "Note: quality review was partial for this run — 4 of 7 findings reviewed by our automated quality gate.",
    ],
    [
      { kind: "failed" as const },
      "Note: quality review could not run for this audit. Findings are shown as produced by the audit engine.",
    ],
  ])("keeps the disclaimer next to the coverage message: %o", (disclaimer, note) => {
    const coverageMessage = "Partial audit · 15 of 16 domains audited. DevOps failed.";
    const email = renderRunCompleteEmail({
      projectName: "Repo",
      runNumber: 3,
      grade: null,
      score: null,
      coverageMessage,
      dashboardUrl: "https://app.vibeaudit.test/runs/3",
      refinementDisclaimer: {
        ...disclaimer,
        helpUrl: "https://app.vibeaudit.test/help/quality-review",
      },
    });

    expect(email.html).toContain(coverageMessage);
    expect(email.html).toContain(note);
    expect(email.html).toContain("Learn more about quality review");
    expect(email.text).toBe(
      `Repo audit run #3 is done. ${coverageMessage} ${note} Learn more about quality review: https://app.vibeaudit.test/help/quality-review. Open it: https://app.vibeaudit.test/runs/3`
    );
  });

  it("escapes the coverage message in the HTML part", () => {
    const email = renderRunCompleteEmail({
      projectName: "Repo",
      runNumber: 3,
      grade: null,
      score: null,
      coverageMessage: "Partial audit · <b>R&D</b> failed.",
      dashboardUrl: "https://app.vibeaudit.test/runs/3",
    });

    expect(email.html).toContain("Partial audit · &lt;b&gt;R&amp;D&lt;/b&gt; failed.");
    expect(email.html).not.toContain("<b>R&D</b>");
    expect(email.text).toContain("Partial audit · <b>R&D</b> failed.");
  });
});

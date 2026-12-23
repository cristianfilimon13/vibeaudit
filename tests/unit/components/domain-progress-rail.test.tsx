import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  DomainProgressRail,
  buildAuditProgressRows,
  buildPromptProgressRows,
} from "@/components/audit/domain-progress-rail";

const DOMAINS = ["ARCHITECTURE", "SECURITY", "CODE_QUALITY", "TESTING"];

function result(domain: string, grade: string | null) {
  return { grade, domainFailed: false, auditPrompt: { domain } };
}

function failedResult(domain: string, failureReason: string | null = null) {
  return { grade: null, domainFailed: true, failureReason, auditPrompt: { domain } };
}

describe("buildPromptProgressRows", () => {
  it("marks saved prompts done, the current domain active and the rest pending", () => {
    const rows = buildPromptProgressRows(DOMAINS, {
      doneDomains: ["ARCHITECTURE"],
      failedDomains: [],
      currentDomain: "SECURITY",
    });

    expect(rows.map((row) => [row.domain, row.state])).toEqual([
      ["ARCHITECTURE", "done"],
      ["SECURITY", "active"],
      ["CODE_QUALITY", "pending"],
      ["TESTING", "pending"],
    ]);
  });

  it("keeps a saved domain done even when the job still names it as current", () => {
    const rows = buildPromptProgressRows(DOMAINS, {
      doneDomains: ["ARCHITECTURE", "SECURITY"],
      failedDomains: [],
      currentDomain: "SECURITY",
    });

    expect(rows[0].state).toBe("done");
    expect(rows[1].state).toBe("done");
    expect(rows[2].state).toBe("pending");
  });

  it("marks a started, unsaved domain active while it can still run", () => {
    const rows = buildPromptProgressRows(DOMAINS, {
      doneDomains: ["ARCHITECTURE"],
      failedDomains: [],
      currentDomain: "CODE_QUALITY",
    });

    expect(rows.map((row) => [row.domain, row.state])).toEqual([
      ["ARCHITECTURE", "done"],
      ["SECURITY", "active"],
      ["CODE_QUALITY", "active"],
      ["TESTING", "pending"],
    ]);
  });

  it("marks a domain the generator finished without saving it as failed", () => {
    const rows = buildPromptProgressRows(DOMAINS, {
      doneDomains: ["ARCHITECTURE"],
      failedDomains: ["SECURITY"],
      currentDomain: "CODE_QUALITY",
    });

    expect(rows.map((row) => [row.domain, row.state])).toEqual([
      ["ARCHITECTURE", "done"],
      ["SECURITY", "failed"],
      ["CODE_QUALITY", "active"],
      ["TESTING", "pending"],
    ]);
  });

  it("shows unsaved domains as waiting when the current domain is unknown", () => {
    const rows = buildPromptProgressRows(DOMAINS, {
      doneDomains: ["ARCHITECTURE"],
      failedDomains: [],
      currentDomain: null,
    });

    expect(rows.map((row) => row.state)).toEqual(["done", "pending", "pending", "pending"]);
  });

  it("gives a domain listed twice one row", () => {
    const rows = buildPromptProgressRows(["ARCHITECTURE", "ARCHITECTURE", "SECURITY"], {
      doneDomains: [],
      failedDomains: [],
      currentDomain: null,
    });

    expect(rows.map((row) => row.domain)).toEqual(["ARCHITECTURE", "SECURITY"]);
  });

  it("uses the domain label for the row name", () => {
    const rows = buildPromptProgressRows(["CODE_QUALITY"], {
      doneDomains: [],
      failedDomains: [],
      currentDomain: null,
    });

    expect(rows[0].label).toBe("Code Quality");
  });
});

describe("buildAuditProgressRows", () => {
  it("marks graded results done, failed results failed and missing results pending", () => {
    const rows = buildAuditProgressRows(DOMAINS, [
      result("ARCHITECTURE", "B"),
      failedResult("SECURITY"),
      result("CODE_QUALITY", null),
    ]);

    expect(rows.map((row) => [row.domain, row.state])).toEqual([
      ["ARCHITECTURE", "done"],
      ["SECURITY", "failed"],
      ["CODE_QUALITY", "pending"],
      ["TESTING", "pending"],
    ]);
  });

  it("keeps a result whose domain is no longer active", () => {
    const rows = buildAuditProgressRows(["ARCHITECTURE"], [
      result("ARCHITECTURE", "A"),
      result("LOGGING", "C"),
    ]);

    expect(rows.map((row) => row.domain)).toEqual(["ARCHITECTURE", "LOGGING"]);
    expect(rows[1].state).toBe("done");
  });

  it("gives a domain one row when the active list or the results repeat it", () => {
    const rows = buildAuditProgressRows(["ARCHITECTURE", "ARCHITECTURE", "SECURITY"], [
      result("ARCHITECTURE", "B"),
      result("LOGGING", null),
      result("LOGGING", "C"),
    ]);

    expect(rows.map((row) => [row.domain, row.state])).toEqual([
      ["ARCHITECTURE", "done"],
      ["SECURITY", "pending"],
      ["LOGGING", "done"],
    ]);
  });

  it("marks a domain without a result active while the runner audits it", () => {
    const rows = buildAuditProgressRows(
      DOMAINS,
      [result("ARCHITECTURE", "B"), result("SECURITY", "C")],
      ["CODE_QUALITY"]
    );

    expect(rows.map((row) => [row.domain, row.state])).toEqual([
      ["ARCHITECTURE", "done"],
      ["SECURITY", "done"],
      ["CODE_QUALITY", "active"],
      ["TESTING", "pending"],
    ]);
  });

  it("lets a saved result win over the in-progress list", () => {
    const rows = buildAuditProgressRows(
      DOMAINS,
      [result("ARCHITECTURE", "B"), failedResult("SECURITY")],
      ["ARCHITECTURE", "SECURITY"]
    );

    expect(rows[0].state).toBe("done");
    expect(rows[1].state).toBe("failed");
  });

  it("reads a failure from domainFailed only, with the stored reason", () => {
    // The report of a good domain can quote the words of a failed one.
    const quotesFailure = {
      ...result("ARCHITECTURE", "B"),
      markdownRaw: "The page prints Audit Failed on error.",
    };
    const rows = buildAuditProgressRows(
      ["ARCHITECTURE", "SECURITY", "TESTING"],
      [
        quotesFailure,
        failedResult("SECURITY", "The engine timed out."),
        // A stored grade does not hide a failure.
        { ...failedResult("TESTING"), grade: "A" },
      ]
    );

    expect(rows.map((row) => [row.domain, row.state, row.reason])).toEqual([
      ["ARCHITECTURE", "done", undefined],
      ["SECURITY", "failed", "The engine timed out."],
      ["TESTING", "failed", "The audit of this domain did not finish."],
    ]);
  });

  it("marks a planned domain without a result failed once the run ended", () => {
    const results = [result("ARCHITECTURE", "B")];

    expect(
      buildAuditProgressRows(["ARCHITECTURE", "TESTING"], results, [], true).map((row) => [
        row.domain,
        row.state,
        row.reason,
      ])
    ).toEqual([
      ["ARCHITECTURE", "done", undefined],
      ["TESTING", "failed", "No result was recorded for this domain."],
    ]);
    // The same rows while the run is active: the domain still waits.
    expect(buildAuditProgressRows(["ARCHITECTURE", "TESTING"], results)[1]).toEqual({
      domain: "TESTING",
      label: "Testing",
      state: "pending",
    });
  });

  it("falls back to the result domains when no active list is known", () => {
    const rows = buildAuditProgressRows([], [result("SECURITY", "B")]);

    expect(rows).toEqual([{ domain: "SECURITY", label: "Security", state: "done" }]);
  });
});

describe("<DomainProgressRail />", () => {
  const promptRows = buildPromptProgressRows(DOMAINS, {
    doneDomains: ["ARCHITECTURE"],
    failedDomains: [],
    currentDomain: "SECURITY",
  });

  it("renders one named row per domain with its state", () => {
    render(<DomainProgressRail rows={promptRows} phase="prompts" />);

    const list = screen.getByRole("list", { name: "Progress by domain" });
    expect(list.tagName).toBe("OL");
    expect(list.querySelectorAll("li")).toHaveLength(4);
    expect(screen.getByRole("listitem", { name: "Architecture: done" })).toHaveAttribute(
      "data-state",
      "done"
    );
    expect(screen.getByRole("listitem", { name: "Security: in progress" })).toHaveAttribute(
      "data-state",
      "active"
    );
    expect(screen.getByRole("listitem", { name: "Testing: waiting" })).toHaveAttribute(
      "data-state",
      "pending"
    );
    expect(screen.getByText("Code Quality")).toBeInTheDocument();
  });

  it("says what each state means while the prompts are tailored", () => {
    render(<DomainProgressRail rows={promptRows} phase="prompts" />);

    expect(screen.getByRole("listitem", { name: "Architecture: done" })).toHaveTextContent(
      "Ready"
    );
    expect(screen.getByRole("listitem", { name: "Security: in progress" })).toHaveTextContent(
      "Tailoring…"
    );
    expect(screen.getByRole("listitem", { name: "Testing: waiting" })).toHaveTextContent(
      "Waiting"
    );
  });

  it("uses the audit words for audit rows", () => {
    const rows = buildAuditProgressRows(DOMAINS, [
      result("ARCHITECTURE", "B"),
      failedResult("SECURITY"),
    ]);
    render(<DomainProgressRail rows={rows} phase="audit" />);

    expect(screen.getByRole("listitem", { name: "Architecture: done" })).toHaveTextContent(
      "Audited"
    );
    expect(screen.getByRole("listitem", { name: "Security: failed" })).toHaveTextContent(
      "Failed"
    );
  });

  it("shows the reason on the row of a failed domain", () => {
    const rows = buildAuditProgressRows(
      ["ARCHITECTURE", "SECURITY"],
      [result("ARCHITECTURE", "B"), failedResult("SECURITY", "The engine timed out.")]
    );
    render(<DomainProgressRail rows={rows} phase="audit" />);

    const row = screen.getByRole("listitem", { name: "Security: failed" });
    expect(row).toHaveTextContent("The engine timed out.");
  });

  it("numbers the waiting domains by their place on the rail", () => {
    render(<DomainProgressRail rows={promptRows} phase="prompts" />);

    expect(screen.getByRole("listitem", { name: "Code Quality: waiting" })).toHaveTextContent(
      "03"
    );
    expect(screen.getByRole("listitem", { name: "Testing: waiting" })).toHaveTextContent("04");
  });
});

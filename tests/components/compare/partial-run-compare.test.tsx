import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A partial run has no overall grade. The compare page turned the missing grade
// into a number, so the page drew a change that nobody measured.

vi.mock("next/navigation", () => ({
  useParams: () => ({ runASlug: "run-a", runBSlug: "run-b" }),
  notFound: () => {
    throw new Error("notFound");
  },
}));

vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext: vi.fn() }),
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "p1",
    projectSlug: "p1",
    resolveRunId: (slug: string) => slug,
    resolveRunSlug: (id: string) => id,
  }),
}));

import CompareDiffPage from "@/app/(dashboard)/projects/[projectSlug]/compare/[runASlug]/[runBSlug]/page";

type Outcome = "EVALUATED" | "FAILED" | "MISSING" | null;

const COMPLETE = { basis: "plan", planned: 3, evaluated: 3, notEvaluated: [], complete: true };
const PARTIAL = {
  basis: "plan",
  planned: 3,
  evaluated: 1,
  notEvaluated: [
    { domain: "SECURITY", outcome: "FAILED" },
    { domain: "DEVOPS", outcome: "MISSING" },
  ],
  complete: false,
};

function side(id: string, overallGrade: string | null, coverage: object) {
  return { id, overallGrade, coverage, completedAt: null, gradingModel: "ceiling_v1" };
}

function change(
  domain: string,
  current: [Outcome, string | null, number | null],
  previous: [Outcome, string | null, number | null]
) {
  return {
    domain,
    currentOutcome: current[0],
    previousOutcome: previous[0],
    currentGrade: current[1],
    previousGrade: previous[1],
    currentScore: current[2],
    previousScore: previous[2],
  };
}

const partialPayload = {
  currentRun: side("run-a", null, PARTIAL),
  previousRun: side("run-b", "D", COMPLETE),
  refinementStatus: { current: "COMPLETED", previous: "COMPLETED" },
  classification: "legacy",
  gradeChanges: [
    change("SECURITY", ["FAILED", null, null], ["EVALUATED", "F", 40]),
    change("TESTING", ["EVALUATED", "B", 85], ["EVALUATED", "C", 75]),
    change("DEVOPS", ["MISSING", null, null], ["EVALUATED", "D", 65]),
  ],
  summary: { newCount: 0, resolvedCount: 1, carriedCount: null },
};

const completePayload = {
  ...partialPayload,
  currentRun: side("run-a", "B", COMPLETE),
  previousRun: side("run-b", "C", COMPLETE),
  gradeChanges: [
    change("SECURITY", ["EVALUATED", "B", 85], ["EVALUATED", "D", 65]),
    change("TESTING", ["EVALUATED", "C", 75], ["EVALUATED", "C", 75]),
    change("DEVOPS", ["EVALUATED", "D", 65], ["EVALUATED", "C", 75]),
  ],
};

async function show(payload: object) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    )
  );
  const view = render(<CompareDiffPage />);
  await screen.findByRole("link", { name: "Change range" });
  return view;
}

/** The table row of a domain: a link that starts with its name, in the "By domain" section. */
function domainRow(label: string): HTMLElement {
  const section = screen.getByRole("heading", { name: "By domain" }).closest("section");
  if (!section) throw new Error("No section for the domains");
  return within(section).getByRole("link", { name: new RegExp(`^${label}\\b`) });
}

function tile(label: string) {
  return screen.getByText(label).parentElement as HTMLElement;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("compare page with a partial run", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("says the overall grades are not comparable, with no rise and no drop", async () => {
    await show(partialPayload);

    const overall = tile("Overall grade");
    expect(overall).toHaveTextContent("Not comparable");
    expect(overall).not.toHaveTextContent(/▲|▼|[+−-]\d/);
    expect(screen.getByText(/score not comparable/)).toBeInTheDocument();
    expect(screen.queryByText(/score Δ/)).not.toBeInTheDocument();
    expect(screen.queryByText(/avg domain delta/)).not.toBeInTheDocument();
  });

  it("shows the coverage of the partial run only, with links to its domains", async () => {
    await show(partialPayload);

    expect(
      screen.getAllByText(/^Partial audit · 1 of 3 domains audited\. Security failed\. DevOps/)
    ).toHaveLength(1);
    const links = within(
      screen.getByRole("list", { name: "Domains that were not audited" })
    ).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/projects/p1/runs/run-a/domains/security",
      "/projects/p1/runs/run-a/domains/devops",
    ]);
  });

  it.each(["Security", "DevOps"])("shows %s as not audited, not as an unchanged grade", async (label) => {
    await show(partialPayload);

    const row = domainRow(label);
    expect(row).toHaveTextContent("Not audited");
    expect(row).not.toHaveTextContent(/±0|▲|▼/);
    expect(row.firstElementChild?.className).not.toMatch(/bg-grade-a|bg-severity-critical/);
  });

  it("keeps the change of a domain that both runs audited", async () => {
    await show(partialPayload);

    expect(domainRow("Testing")).toHaveTextContent("+1");
  });

  it("puts the domains without a change to show after the ones with a change", async () => {
    await show(partialPayload);

    const order = ["Testing", "Security", "DevOps"].map((label) => domainRow(label));
    expect(order[0].compareDocumentPosition(order[1])).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(order[1].compareDocumentPosition(order[2])).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("leaves a gap in the score trend for the partial run", async () => {
    await show(partialPayload);

    const trend = screen.getByTestId("score-trend");
    expect(within(trend).getAllByText("Partial audit").length).toBeGreaterThan(0);
    // The stand-in number for a missing grade.
    expect(trend).not.toHaveTextContent("40");
  });

  it("says which domains the title comparison leaves out", async () => {
    await show(partialPayload);

    expect(
      screen.getByText(/New and resolved count only the domains that both runs audited\./)
    ).toHaveTextContent("Left out: Security and DevOps.");
    expect(screen.queryByText("changed across all domains")).not.toBeInTheDocument();
    expect(screen.getByText("changed in the 1 domain both runs audited")).toBeInTheDocument();
  });

  it("explains the counts of a comparison with lineage", async () => {
    await show({
      ...partialPayload,
      classification: "lineage",
      gradeChanges: [
        ...partialPayload.gradeChanges,
        change("LOGGING", ["EVALUATED", "C", 75], ["FAILED", null, null]),
      ],
    });

    expect(screen.getByText(/has no result for DevOps/)).toHaveTextContent(
      "its earlier findings count neither as new nor as resolved"
    );
    expect(screen.getByText(/The audit of Security did not finish/)).toHaveTextContent(
      "counts as resolved only after a re-check"
    );
    expect(screen.getByText(/did not audit Logging/)).toHaveTextContent(
      "older problems there can count as new"
    );
    expect(screen.queryByText(/Compared by title/)).not.toBeInTheDocument();
    expect(screen.queryByText("changed across all domains")).not.toBeInTheDocument();
  });

  it("tells a domain that was not in the run from one that was not audited, and opens the run that has it", async () => {
    await show({
      ...partialPayload,
      gradeChanges: [change("LOGGING", [null, null, null], ["EVALUATED", "C", 75])],
    });

    const row = domainRow("Logging");
    expect(row).toHaveTextContent("Not in this run");
    expect(row).not.toHaveTextContent("Not audited");
    expect(row).toHaveAttribute("href", "/projects/p1/runs/run-b/domains/logging");
  });

  it("compares no overall grade when the earlier run is the partial one", async () => {
    await show({
      ...partialPayload,
      currentRun: side("run-a", "D", COMPLETE),
      previousRun: side("run-b", null, PARTIAL),
      gradeChanges: [
        change("SECURITY", ["EVALUATED", "D", 65], ["FAILED", null, null]),
        change("TESTING", ["EVALUATED", "C", 75], ["EVALUATED", "C", 75]),
      ],
    });

    expect(tile("Overall grade")).toHaveTextContent("Not comparable");
    expect(domainRow("Security")).toHaveTextContent("Not audited");
    expect(domainRow("Security")).not.toHaveTextContent(/▲|▼|±0/);
    expect(domainRow("Testing")).toHaveTextContent("±0");
    expect(
      within(screen.getByRole("list", { name: "Domains that were not audited" })).getAllByRole(
        "link"
      )[0]
    ).toHaveAttribute("href", "/projects/p1/runs/run-b/domains/security");
  });
});

// Controls: two complete runs keep the difference they had.
describe("compare page with two complete runs", () => {
  it("shows the overall change, the average and the change of each domain", async () => {
    await show(completePayload);

    expect(tile("Overall grade")).toHaveTextContent("▲ +1");
    expect(screen.getByText(/score Δ \+3/)).toBeInTheDocument();
    expect(screen.getByText("+3 avg domain delta")).toBeInTheDocument();
    expect(domainRow("Security")).toHaveTextContent("+2");
    expect(domainRow("Testing")).toHaveTextContent("±0");
    expect(domainRow("DevOps")).toHaveTextContent("-1");
    expect(screen.getByText("changed across all domains")).toBeInTheDocument();
    expect(screen.queryByText(/Not comparable|Not audited|Partial audit|Left out/)).not.toBeInTheDocument();
  });

  it("does not show a lower average in green", async () => {
    await show({
      ...completePayload,
      gradeChanges: [change("SECURITY", ["EVALUATED", "D", 65], ["EVALUATED", "C", 75])],
    });

    expect(screen.getByText("-10 avg domain delta").className).not.toContain("text-grade-a");
  });
});

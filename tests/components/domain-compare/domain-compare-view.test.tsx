import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { comparisonFixture, fixture } from "../../../design-system/reference/domain-compare/fixture";
import { DomainCompareView } from "@/components/redesign/domain-compare/domain-compare-view";
import type { DomainCompareResponse, DomainHistoryResponse } from "@/lib/audit/domain-match/compare-types";

const { history, data } = comparisonFixture(fixture.defaultOlderId, "matched");
const matched = data!;

function renderView(nextHistory: DomainHistoryResponse = history, nextData: DomainCompareResponse = matched) {
  return render(
    <DomainCompareView
      history={nextHistory}
      data={nextData}
      selectedOlderId={fixture.defaultOlderId}
      onSelectOlder={() => {}}
      onRetry={() => {}}
      retrying={false}
    />,
  );
}

afterEach(cleanup);

describe("DomainCompareView", () => {
  it("states only what the compared pair knows in a finding's context", () => {
    renderView();

    const aside = screen.getAllByText("Context")[0].closest("aside")!;
    expect(within(aside).queryByText("First seen")).not.toBeInTheDocument();
    expect(within(aside).queryByText("Persistent")).not.toBeInTheDocument();
    expect(within(aside).getByText("Older · 25 Nov 2026")).toBeInTheDocument();
    expect(within(aside).getByText("Live · 30 Nov 2026")).toBeInTheDocument();
  });

  it("dates a fixed finding by the older result, the only one that has it", () => {
    renderView();
    fireEvent.click(screen.getByRole("button", { name: /^Fixed/ }));

    const aside = screen.getAllByText("Context")[0].closest("aside")!;
    expect(within(aside).getByText("Older · 25 Nov 2026")).toBeInTheDocument();
    expect(within(aside).queryByText(/^Live ·/)).not.toBeInTheDocument();
  });

  it("dates a new finding by the live result only", () => {
    renderView();
    fireEvent.click(screen.getByRole("button", { name: /^New/ }));

    const aside = screen.getAllByText("Context")[0].closest("aside")!;
    expect(within(aside).getByText("Live · 30 Nov 2026")).toBeInTheDocument();
    expect(within(aside).queryByText(/^Older ·/)).not.toBeInTheDocument();
  });

  it("states no score impact the comparison can't compute", () => {
    renderView();

    for (const aside of screen.getAllByText("Context").map((label) => label.closest("aside")!)) {
      expect(within(aside).queryByText("Score impact")).not.toBeInTheDocument();
    }
  });

  it("explains a live finding that matches more than one older finding", () => {
    const [first, ...rest] = matched.groups!.stillThere;
    const extra = { ...first.older[0], id: `${first.older[0].id}-twin` };
    renderView(history, {
      ...matched,
      groups: { ...matched.groups!, stillThere: [{ ...first, older: [...first.older, extra] }, ...rest] },
    });

    expect(screen.getByText(
      "Some live findings match more than one older finding. Still there counts each live finding once.",
    )).toBeInTheDocument();
    expect(screen.getAllByText("Matches 2 older findings").length).toBeGreaterThan(0);
  });

  it("shows a resolved finding as plain Resolved: the comparison has no re-check", () => {
    const [first, ...rest] = matched.groups!.fixed;
    renderView(history, {
      ...matched,
      groups: { ...matched.groups!, fixed: [{ ...first, status: "RESOLVED" }, ...rest] },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Fixed/ }));

    expect(screen.queryByText(/ready to re-check/)).not.toBeInTheDocument();
    const row = screen.getAllByText(first.title)[0].closest("li")!;
    // One badge in the wide row, one in the narrow card; the context history adds its own.
    const badges = within(row).getAllByText("Resolved").filter((element) => !element.closest("aside"));
    expect(badges).toHaveLength(2);
  });

  it("shows no merge note when every pair is one to one", () => {
    renderView();

    expect(screen.queryByText(/match more than one older finding/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Matches \d+ older findings/)).not.toBeInTheDocument();
  });

  it("adds the time to history entries that share a day", () => {
    const [previous, baseline] = history.history;
    renderView({
      ...history,
      live: { ...history.live, createdAt: "2026-11-30T02:00:00Z" },
      history: [{ ...previous, createdAt: "2026-11-30T01:15:00Z" }, baseline],
    }, {
      ...matched,
      older: { ...matched.older, createdAt: "2026-11-30T01:15:00Z" },
    });

    const rail = screen.getByRole("complementary", { name: "Result history" });
    expect(within(rail).getByText("30 Nov 2026 · 02:00 UTC")).toBeInTheDocument();
    expect(within(rail).getByText("30 Nov 2026 · 01:15 UTC")).toBeInTheDocument();
    expect(within(rail).getByText("18 Nov 2026")).toBeInTheDocument();
  });
});

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { NextRunStrip } from "@/components/redesign/projects/next-run-strip";

// The strip groups what configures the next run, in the order you decide it:
// engine, branch, track changes, Run audit. A busy run hides the options; a project
// with no completed run cannot track changes.

function renderStrip(props: Partial<Parameters<typeof NextRunStrip>[0]> = {}) {
  const onTrackChangesChange = vi.fn();
  render(
    <NextRunStrip
      busy={false}
      engineSelector={<span>Engine picker</span>}
      trackChanges={false}
      onTrackChangesChange={onTrackChangesChange}
      baselineRunNumber={4}
      {...props}
    >
      <button type="button">Run audit</button>
    </NextRunStrip>
  );
  return { onTrackChangesChange, group: screen.getByRole("group", { name: "Next run" }) };
}

describe("NextRunStrip", () => {
  it("shows the engine picker, the track-changes toggle and Run audit, in that order", () => {
    const { group } = renderStrip();

    const engine = within(group).getByText("Engine picker");
    const toggle = within(group).getByRole("switch", { name: "Track changes since run #4" });
    const run = within(group).getByRole("button", { name: "Run audit" });

    expect(engine.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggle.compareDocumentPosition(run) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the branch picker between the engine picker and the toggle", () => {
    const { group } = renderStrip({ branchPicker: <span>Branch picker</span> });

    const branch = within(group).getByText("Branch picker");
    const engine = within(group).getByText("Engine picker");
    const toggle = within(group).getByRole("switch", { name: "Track changes since run #4" });

    expect(engine.compareDocumentPosition(branch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(branch.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("leaves the engine picker out when the session may not choose the engine", () => {
    const { group } = renderStrip({ engineSelector: null });

    expect(within(group).queryByText("Engine picker")).not.toBeInTheDocument();
    expect(within(group).getByRole("switch", { name: "Track changes since run #4" })).toBeInTheDocument();
  });

  it("reports a toggle change", () => {
    const { group, onTrackChangesChange } = renderStrip();

    fireEvent.click(within(group).getByRole("switch", { name: "Track changes since run #4" }));

    expect(onTrackChangesChange).toHaveBeenCalledWith(true);
  });

  it("disables track changes when the project has no completed run", () => {
    const { group, onTrackChangesChange } = renderStrip({
      baselineRunNumber: null,
      trackChanges: true,
    });

    const toggle = within(group).getByRole("switch", { name: "Track changes" });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(within(group).getByText("· needs a completed run first")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(onTrackChangesChange).not.toHaveBeenCalled();
  });

  // The project has completed runs, but none on the branch of the next run.
  it("names the branch that has no completed run", () => {
    const { group } = renderStrip({
      baselineRunNumber: null,
      branchWithoutBaseline: "feature/x",
      trackChanges: true,
    });

    expect(within(group).getByRole("switch", { name: "Track changes" })).toBeDisabled();
    expect(
      within(group).getByText("· needs a completed run on feature/x first")
    ).toBeInTheDocument();
  });

  it("hides the options while a run is active, and keeps Run audit", () => {
    const { group } = renderStrip({ busy: true, branchPicker: <span>Branch picker</span> });

    expect(within(group).getByText("Options come back when the current audit ends.")).toBeInTheDocument();
    expect(within(group).queryByText("Engine picker")).not.toBeInTheDocument();
    expect(within(group).queryByText("Branch picker")).not.toBeInTheDocument();
    expect(within(group).queryByRole("switch")).not.toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Run audit" })).toBeInTheDocument();
  });

  // A11y M-04: the sentence was a `title` on the label.
  it("shows what track changes does as text beside the label, with no title", () => {
    const { group } = renderStrip({ baselineRunNumber: 4 });

    const note = within(group).getByText(
      "· Carries the open findings of run #4 forward and marks what got fixed."
    );
    expect(note).toBeVisible();
    expect(note.closest("label")).not.toHaveAttribute("title");
    expect(group.querySelector("[title]")).toBeNull();
  });

  it("keeps the unavailable sentence when no completed run exists", () => {
    const { group } = renderStrip({ baselineRunNumber: null });

    expect(within(group).queryByText(/Carries the open findings/)).not.toBeInTheDocument();
    expect(within(group).getByText("· needs a completed run first")).toBeInTheDocument();
  });
});

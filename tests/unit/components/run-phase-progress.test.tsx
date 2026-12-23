import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RunPhaseProgress, deriveSegmentStates } from "@/components/audit/run-phase-progress";
import type { AuditRunStatus } from "@/generated/prisma";

const ALL_STATUSES: AuditRunStatus[] = [
  "PREPARING_CLONE",
  "PREPARING_INDEX",
  "PREPARING_PROMPTS",
  "PENDING",
  "RUNNING",
  "PARSING",
  "REFINING",
  "COMPLETED",
  "FAILED",
  "CANCELED",
  "PREPARING_CHECKLIST",
  "AWAITING_CHECKLIST_APPROVAL",
];

function segmentStateFor(segmentLabel: string) {
  const segment = screen.getByRole("listitem", {
    name: new RegExp(`^${segmentLabel}:`, "i"),
  });
  return segment.getAttribute("data-state");
}

describe("<RunPhaseProgress />", () => {
  it.each(ALL_STATUSES)("renders without throwing for status=%s", (status) => {
    render(<RunPhaseProgress status={status} />);
    expect(screen.getByRole("list", { name: /audit run progress/i })).toBeInTheDocument();
  });

  it("marks Indexing active for PREPARING_INDEX with the right sub-label", () => {
    render(<RunPhaseProgress status="PREPARING_INDEX" />);
    expect(segmentStateFor("Indexing")).toBe("active");
    expect(segmentStateFor("Running")).toBe("pending");
    expect(segmentStateFor("Refining")).toBe("pending");
    expect(segmentStateFor("Done")).toBe("pending");
    expect(screen.getByText("Building code graph…")).toBeInTheDocument();
  });

  it("marks Indexing done + Running active for RUNNING", () => {
    render(<RunPhaseProgress status="RUNNING" />);
    expect(segmentStateFor("Indexing")).toBe("done");
    expect(segmentStateFor("Running")).toBe("active");
    expect(segmentStateFor("Refining")).toBe("pending");
  });

  it("marks all segments done for COMPLETED", () => {
    render(<RunPhaseProgress status="COMPLETED" />);
    for (const label of ["Indexing", "Running", "Refining", "Done"]) {
      expect(segmentStateFor(label)).toBe("done");
    }
  });

  it("marks the failed segment red and shows errorMessage when FAILED + failedPhase=PROMPTS", () => {
    render(
      <RunPhaseProgress
        status="FAILED"
        failedPhase="PROMPTS"
        errorMessage="Prompt generation timed out"
      />
    );
    expect(segmentStateFor("Indexing")).toBe("failed");
    expect(segmentStateFor("Running")).toBe("pending");
    expect(screen.getByText("Prompt generation timed out")).toBeInTheDocument();
  });

  it("marks the failed segment red for FAILED + failedPhase=REFINE", () => {
    render(<RunPhaseProgress status="FAILED" failedPhase="REFINE" />);
    expect(segmentStateFor("Indexing")).toBe("done");
    expect(segmentStateFor("Running")).toBe("done");
    expect(segmentStateFor("Refining")).toBe("failed");
  });

  // Both checklist statuses sit on the PREPARING_PROMPTS segment.
  it.each([
    ["PREPARING_CHECKLIST", "Compiling checklist…"],
    ["AWAITING_CHECKLIST_APPROVAL", "Waiting for your approval"],
  ] as const)("marks Indexing active for %s with sub-label %s", (status, subLabel) => {
    render(<RunPhaseProgress status={status} />);
    expect(segmentStateFor("Indexing")).toBe("active");
    expect(segmentStateFor("Running")).toBe("pending");
    expect(segmentStateFor("Refining")).toBe("pending");
    expect(segmentStateFor("Done")).toBe("pending");
    expect(screen.getByText(subLabel)).toBeInTheDocument();
  });

  it("maps failedPhase=CHECKLIST_COMPILE to the Indexing segment", () => {
    render(<RunPhaseProgress status="FAILED" failedPhase="CHECKLIST_COMPILE" />);
    expect(segmentStateFor("Indexing")).toBe("failed");
    expect(segmentStateFor("Running")).toBe("pending");
  });

  it("maps failedPhase=CHECKS to the Running segment", () => {
    render(<RunPhaseProgress status="FAILED" failedPhase="CHECKS" />);
    expect(segmentStateFor("Indexing")).toBe("done");
    expect(segmentStateFor("Running")).toBe("failed");
    expect(segmentStateFor("Refining")).toBe("pending");
  });

  it("falls back to RUNNING segment when FAILED has no failedPhase", () => {
    render(<RunPhaseProgress status="FAILED" />);
    expect(segmentStateFor("Indexing")).toBe("done");
    expect(segmentStateFor("Running")).toBe("failed");
  });

  it("marks the canceled segment with line-through label for CANCELED", () => {
    render(<RunPhaseProgress status="CANCELED" />);
    expect(segmentStateFor("Running")).toBe("canceled");
    expect(screen.getByText("Canceled.")).toBeInTheDocument();
  });

  it("uses aria-live polite for the sub-label", () => {
    render(<RunPhaseProgress status="PREPARING_CLONE" />);
    const subLabel = screen.getByText("Cloning repository…");
    expect(subLabel.getAttribute("aria-live")).toBe("polite");
  });

  it("renders an aria-label per segment with state", () => {
    render(<RunPhaseProgress status="RUNNING" />);
    const list = screen.getByRole("list", { name: /audit run progress/i });
    const items = within(list).getAllByRole("listitem");
    expect(items.length).toBe(4);
    expect(items[0].getAttribute("aria-label")).toBe("Indexing: done");
    expect(items[1].getAttribute("aria-label")).toBe("Running: active");
  });
});

describe("deriveSegmentStates", () => {
  it("returns all 4 segments for every AuditRunStatus", () => {
    for (const status of ALL_STATUSES) {
      const states = deriveSegmentStates(status, null);
      expect(Object.keys(states).sort()).toEqual([
        "done",
        "indexing",
        "refining",
        "running",
      ]);
    }
  });
});

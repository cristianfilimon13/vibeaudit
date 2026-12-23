import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// FindingCard is wrapped in React.memo and FindingList stabilizes
// the callbacks it passes via useCallback — together these suppress re-renders of
// every card when the parent re-renders for an unrelated reason. We verify the two
// halves: (1) the callback references FindingList hands down are stable across a
// re-render, and (2) the exported FindingCard is actually a memoized component.

// Capture the props FindingCard receives on every render so we can compare the
// callback identities across a forced parent re-render.
const captured: Array<{ onStatusChange: unknown; onVerifyFix: unknown }> = [];
vi.mock("@/components/findings/finding-card", () => ({
  FindingCard: (props: { onStatusChange: unknown; onVerifyFix: unknown; finding: { id: string } }) => {
    captured.push({ onStatusChange: props.onStatusChange, onVerifyFix: props.onVerifyFix });
    return <div data-testid={`card-${props.finding.id}`} />;
  },
}));

import { FindingList } from "@/components/findings/finding-list";

function makeFinding(id: string) {
  return {
    id,
    severity: "HIGH",
    status: "OPEN",
    title: `Finding ${id}`,
    description: "d",
    filePath: "src/x.ts",
    lineNumber: 1,
    codeSnippet: null,
    suggestion: "s",
    category: "Security",
    findingRef: id,
    lineageStatus: "NEW",
  };
}

describe("FindingList memoization", () => {
  it("passes reference-stable callbacks across a parent re-render", () => {
    captured.length = 0;
    // Stable prop references so a re-render with identical props is the scenario
    // React.memo is meant to short-circuit.
    const findings = [makeFinding("a")];
    const onUpdate = vi.fn();

    const { rerender } = render(
      <FindingList runId="run-1" findings={findings} onUpdate={onUpdate} />
    );
    rerender(<FindingList runId="run-1" findings={findings} onUpdate={onUpdate} />);

    expect(captured.length).toBeGreaterThanOrEqual(2);
    const first = captured[0];
    const last = captured[captured.length - 1];
    // useCallback keeps these identical across renders → memo can suppress the card.
    expect(last.onStatusChange).toBe(first.onStatusChange);
    expect(last.onVerifyFix).toBe(first.onVerifyFix);
  });
});

describe("FindingCard is memoized", () => {
  it("exports a React.memo component", async () => {
    // Import the real component (not the mock above) in an isolated module registry.
    const actual = await vi.importActual<typeof import("@/components/findings/finding-card")>(
      "@/components/findings/finding-card"
    );
    expect(
      (actual.FindingCard as unknown as { $$typeof?: symbol }).$$typeof
    ).toBe(Symbol.for("react.memo"));
  });
});

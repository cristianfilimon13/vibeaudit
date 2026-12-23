import { StrictMode, useRef, useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useFocusAfterStatusChange } from "@/hooks/use-focus-after-status-change";

// A11y M-08 (2026-11-28 audit): a status change takes the pressed button away
// and often moves the row to another section. Focus must follow the row.

function Row({
  id,
  status,
  onAct,
}: {
  id: string;
  status: string;
  onAct?: () => void;
}) {
  const toggleRef = useRef<HTMLButtonElement>(null);
  const expectStatusChange = useFocusAfterStatusChange(id, status, toggleRef);
  return (
    <div>
      <button ref={toggleRef} type="button">
        Toggle {id}
      </button>
      {status === "OPEN" && (
        <button
          type="button"
          onClick={() => {
            expectStatusChange();
            onAct?.();
          }}
        >
          Act on {id}
        </button>
      )}
    </div>
  );
}

// Two sections, like the tier sections of a finding list: a row that changes
// status moves to the other parent, so React unmounts it and mounts a new one.
function Sections({ strict = false }: { strict?: boolean }) {
  const [statuses, setStatuses] = useState<Record<string, string>>({ a: "OPEN", b: "OPEN" });
  const rows = Object.entries(statuses);
  const tree = (
    <>
      {["OPEN", "DONE"].map((section) => (
        <section key={section} aria-label={section}>
          {rows
            .filter(([, status]) => (status === "OPEN") === (section === "OPEN"))
            .map(([id, status]) => (
              <Row
                key={id}
                id={id}
                status={status}
                onAct={() => setStatuses((current) => ({ ...current, [id]: "DONE" }))}
              />
            ))}
        </section>
      ))}
    </>
  );
  return strict ? <StrictMode>{tree}</StrictMode> : tree;
}

describe("useFocusAfterStatusChange", () => {
  it("focuses the target when the row stays mounted", () => {
    function Stay() {
      const [status, setStatus] = useState("OPEN");
      return <Row id="a" status={status} onAct={() => setStatus("DONE")} />;
    }
    render(<Stay />);

    screen.getByRole("button", { name: "Act on a" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "Act on a" }));

    expect(screen.getByRole("button", { name: "Toggle a" })).toHaveFocus();
  });

  it("focuses the new target when the row moves to another parent", () => {
    render(<Sections />);
    const before = screen.getByRole("button", { name: "Toggle a" });

    screen.getByRole("button", { name: "Act on a" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "Act on a" }));

    const after = screen.getByRole("button", { name: "Toggle a" });
    expect(after).not.toBe(before);
    expect(after.closest("section")).toHaveAttribute("aria-label", "DONE");
    expect(after).toHaveFocus();
  });

  it("focuses the new target once in StrictMode", () => {
    render(<Sections strict />);

    screen.getByRole("button", { name: "Act on a" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "Act on a" }));

    expect(screen.getByRole("button", { name: "Toggle a" })).toHaveFocus();
  });

  it("leaves the other rows alone", () => {
    render(<Sections />);

    screen.getByRole("button", { name: "Act on a" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "Act on a" }));

    expect(screen.getByRole("button", { name: "Toggle b" })).not.toHaveFocus();
  });

  it("does not steal focus on the first render, in StrictMode too", () => {
    render(
      <StrictMode>
        <Row id="a" status="OPEN" />
      </StrictMode>
    );
    expect(screen.getByRole("button", { name: "Toggle a" })).not.toHaveFocus();
  });

  it("does not move focus for a status change nobody asked for", () => {
    const { rerender } = render(<Row id="a" status="OPEN" />);
    rerender(<Row id="a" status="DONE" />);
    expect(screen.getByRole("button", { name: "Toggle a" })).not.toHaveFocus();
  });

  it("forgets a request when the row goes away and no row takes its place", async () => {
    const { unmount } = render(<Row id="a" status="OPEN" />);
    fireEvent.click(screen.getByRole("button", { name: "Act on a" }));
    unmount();
    // The request is dropped in a microtask: a row that mounts in the same
    // commit still gets it, a later one does not.
    await act(async () => {
      await Promise.resolve();
    });

    render(<Row id="a" status="DONE" />);
    expect(screen.getByRole("button", { name: "Toggle a" })).not.toHaveFocus();
  });

  it("does not take focus from a control the user moved to", () => {
    // The action failed, so the status stayed. The user went on to another
    // control, and a later refresh changes the status after all.
    const page = (status: string) => (
      <>
        <Row id="a" status={status} />
        <button type="button">Elsewhere</button>
      </>
    );
    const { rerender } = render(page("OPEN"));
    const action = screen.getByRole("button", { name: "Act on a" });
    action.focus();
    fireEvent.click(action);

    screen.getByRole("button", { name: "Elsewhere" }).focus();
    rerender(page("DONE"));

    expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Toggle a" })).not.toHaveFocus();
  });

  it("moves focus when the status lands while a dialog still holds focus", () => {
    // A dialog confirms the action. Its status can land before the dialog
    // closes and hands focus back.
    const page = (status: string) => (
      <>
        <Row id="a" status={status} />
        <div role="dialog" aria-label="Confirm">
          <button type="button">Confirm</button>
        </div>
      </>
    );
    const { rerender } = render(page("OPEN"));
    const action = screen.getByRole("button", { name: "Act on a" });
    action.focus();
    fireEvent.click(action);

    screen.getByRole("button", { name: "Confirm" }).focus();
    rerender(page("DONE"));

    expect(screen.getByRole("button", { name: "Toggle a" })).toHaveFocus();
  });

  it("does not move focus when the status the user asked for has not landed", () => {
    const { rerender } = render(<Row id="a" status="OPEN" />);
    fireEvent.click(screen.getByRole("button", { name: "Act on a" }));
    // A refetch that returns the old status.
    rerender(<Row id="a" status="OPEN" />);
    expect(screen.getByRole("button", { name: "Toggle a" })).not.toHaveFocus();
  });
});

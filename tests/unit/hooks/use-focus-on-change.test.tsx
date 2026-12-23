import { StrictMode, useRef, useState } from "react";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useFocusOnChange } from "@/hooks/use-focus-on-change";

function Steps() {
  const [step, setStep] = useState(1);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useFocusOnChange(headingRef, step);
  return (
    <div>
      <h2 ref={headingRef} tabIndex={-1}>
        Step {step}
      </h2>
      <button type="button" onClick={() => setStep((s) => s + 1)}>
        Next
      </button>
    </div>
  );
}

// A11y M-08 (2026-11-28 audit): when a step replaces the content, focus must
// move to the new content, not drop to the body.
describe("useFocusOnChange", () => {
  it("does not steal focus on the first render", () => {
    render(<Steps />);
    expect(screen.getByRole("heading")).not.toHaveFocus();
  });

  it("does not steal focus on the first render in StrictMode", () => {
    // StrictMode runs each effect twice on mount, with the same refs.
    render(
      <StrictMode>
        <Steps />
      </StrictMode>
    );
    expect(screen.getByRole("heading")).not.toHaveFocus();
  });

  it("focuses the target when the key changes", () => {
    render(<Steps />);
    act(() => {
      screen.getByRole("button", { name: "Next" }).click();
    });
    expect(screen.getByRole("heading", { name: "Step 2" })).toHaveFocus();
  });
});

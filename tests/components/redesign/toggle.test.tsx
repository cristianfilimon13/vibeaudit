import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Toggle } from "@/components/redesign/primitives/toggle";

describe("Toggle", () => {
  it("renders with role='switch' and aria-checked reflecting state", () => {
    render(<Toggle checked={false} onChange={() => {}} />);
    const sw = screen.getByRole("switch");
    expect(sw).toHaveAttribute("aria-checked", "false");
  });

  it("aria-checked is true when checked", () => {
    render(<Toggle checked={true} onChange={() => {}} />);
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  });

  it("calls onChange with negated value on click", () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("toggles via Enter and Space keys", () => {
    const onChange = vi.fn();
    render(<Toggle checked={true} onChange={onChange} />);
    const sw = screen.getByRole("switch");
    fireEvent.keyDown(sw, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith(false);
    fireEvent.keyDown(sw, { key: " " });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("does not fire onChange when disabled", () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onChange={onChange} disabled />);
    const sw = screen.getByRole("switch");
    fireEvent.keyDown(sw, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("forwards aria-labelledby prop to the button", () => {
    render(<Toggle checked={false} onChange={() => {}} aria-labelledby="lbl-1" />);
    expect(screen.getByRole("switch")).toHaveAttribute("aria-labelledby", "lbl-1");
  });

  it("forwards aria-label prop to the button", () => {
    render(<Toggle checked={false} onChange={() => {}} aria-label="Mute" />);
    expect(screen.getByRole("switch")).toHaveAttribute("aria-label", "Mute");
  });
});

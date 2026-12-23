import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Toggle } from "@/components/redesign/primitives/toggle";

describe("Toggle", () => {
  it("exposes switch role with aria-checked state", () => {
    const { rerender } = render(<Toggle checked={false} onChange={() => {}} />);
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");

    rerender(<Toggle checked onChange={() => {}} />);
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  });

  it("fires onChange with the inverted value on click", () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("toggles via keyboard Enter and Space", () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onChange={onChange} />);
    const sw = screen.getByRole("switch");
    fireEvent.keyDown(sw, { key: "Enter" });
    fireEvent.keyDown(sw, { key: " " });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenNthCalledWith(1, true);
    expect(onChange).toHaveBeenNthCalledWith(2, true);
  });

  it("ignores keyboard and click when disabled", () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} disabled onChange={onChange} />);
    const sw = screen.getByRole("switch");
    fireEvent.keyDown(sw, { key: "Enter" });
    fireEvent.click(sw);
    expect(onChange).not.toHaveBeenCalled();
  });
});

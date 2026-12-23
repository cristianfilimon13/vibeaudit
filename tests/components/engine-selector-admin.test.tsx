import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  EngineSelectorAdmin,
  ENGINE_LABELS,
  ENGINE_OPTIONS,
} from "@/components/projects/engine-selector-admin";

describe("EngineSelectorAdmin", () => {
  it("renders all audit engine options and emits changes", async () => {
    const onChange = vi.fn();
    render(<EngineSelectorAdmin value="claude_sdk" onChange={onChange} />);

    expect(ENGINE_OPTIONS).toEqual([
      "claude_sdk",
      "claude_api",
      "claude_cli",
      "codex_cli",
      "openrouter",
    ]);
    expect(ENGINE_LABELS.codex_cli).toBe("Codex CLI");
    expect(ENGINE_LABELS.openrouter).toBe("OpenRouter");
    // The homegrown Messages-API loop must not be labelled as the
    // official Claude Agent SDK.
    expect(ENGINE_LABELS.claude_sdk).toBe("Legacy Messages Tool Loop");
    expect(screen.getByRole("combobox", { name: /audit engine/i })).toBeVisible();
    expect(screen.getByText("Legacy Messages Tool Loop")).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows the OpenRouter model cascade only for the OpenRouter engine", () => {
    const onChange = vi.fn();
    const onModelChange = vi.fn();

    const { rerender } = render(
      <EngineSelectorAdmin
        value="claude_sdk"
        onChange={onChange}
        model="mimo/mimo-v2.5-pro"
        onModelChange={onModelChange}
      />
    );

    expect(screen.queryByRole("combobox", { name: /openrouter model/i })).toBeNull();

    rerender(
      <EngineSelectorAdmin
        value="openrouter"
        onChange={onChange}
        model="mimo/mimo-v2.5-pro"
        onModelChange={onModelChange}
      />
    );

    expect(screen.getByRole("combobox", { name: /openrouter model/i })).toBeVisible();
  });
});

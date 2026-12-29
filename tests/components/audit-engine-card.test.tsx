import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditEngineCard } from "@/components/settings/audit-engine-card";
import type { EngineSettings } from "@/lib/audit/engine-settings";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const setup: EngineSettings = {
  engine: "claude_cli", backend: "claude_cli", fallback: "claude_cli",
  source: "auto", available: true, unavailable: {}, error: null,
  models: {
    claude_cli: { model: "sonnet", source: "environment", fallback: "sonnet" },
    codex_cli: { model: "@default", source: "auto", fallback: "@default" },
  },
};

afterEach(() => vi.unstubAllGlobals());

describe("Audit engine settings", () => {
  it("validates edits, tests only the saved model and restores the fallback on clear", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ...setup,
        models: {
          ...setup.models,
          claude_cli: { model: "opus[1m]", source: "database", fallback: "sonnet" },
        },
      }))
      .mockResolvedValueOnce(Response.json({ model: "claude-opus-version" }))
      .mockResolvedValueOnce(Response.json(setup));
    vi.stubGlobal("fetch", fetch);
    render(<AuditEngineCard setup={setup} />);
    const field = screen.getByLabelText("Claude CLI model");
    const test = screen.getByRole("button", { name: "Test Claude CLI" });
    const save = screen.getByRole("button", { name: "Save changes" });
    expect(field).toHaveAttribute("placeholder", "sonnet");
    expect(screen.getByLabelText("Codex CLI model")).toHaveAttribute("placeholder", "Codex default");
    fireEvent.change(field, { target: { value: "--flag" } });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(save).toBeDisabled();
    fireEvent.change(field, { target: { value: " opus[1m] " } });
    expect(test).toBeDisabled();
    fireEvent.click(save);
    expect(await screen.findByText("Saved here")).toBeVisible();
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ claudeModel: "opus[1m]" });
    fireEvent.click(test);
    expect(await screen.findByText("claude-opus-version answered.")).toBeVisible();
    expect(fetch.mock.calls[1][0]).toBe("/api/admin/audit-backend/test");
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ engine: "claude_cli" });
    fireEvent.click(screen.getByRole("button", { name: "Clear Claude CLI model" }));
    expect(screen.queryByText(/answered/)).toBeNull();
    fireEvent.click(save);
    expect(await screen.findByText("From the env file")).toBeVisible();
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ claudeModel: "" });
    expect(field).toHaveValue("");
  });

  it("shows a refusal next to the tested field", async () => {
    const error = "Codex refused this model.";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error }, { status: 400 })));
    render(<AuditEngineCard setup={setup} />);
    fireEvent.click(screen.getByRole("button", { name: "Test Codex CLI" }));
    expect(await screen.findByText(error)).toBeVisible();
    expect(screen.getByLabelText("Codex CLI model")).toHaveAccessibleDescription(error);
  });
});

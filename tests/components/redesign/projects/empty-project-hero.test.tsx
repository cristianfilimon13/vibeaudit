import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { EmptyProjectHero } from "@/components/redesign/projects/empty-project-hero";

// The hero copy states only what the product does, with no vendor
// promise ("3 hours", "in parallel"). The prompts link and tip appear only when
// the session can open the prompts page.

const INTRO =
  "VibeAudit audits the repo in 16 domains: security, performance, accessibility, architecture and more. The first run is your baseline. Its duration depends on the repo size and the engine.";

function renderHero(props: Partial<Parameters<typeof EmptyProjectHero>[0]> = {}) {
  const onRun = vi.fn();
  render(
    <EmptyProjectHero
      projectName="Alpha App"
      projectSlug="alpha-app"
      onRun={onRun}
      canConfigurePrompts={false}
      {...props}
    />
  );
  return { onRun };
}

describe("EmptyProjectHero", () => {
  it("renders the hero copy", () => {
    renderHero({ canConfigurePrompts: true });

    expect(screen.getByRole("heading", { level: 2, name: "Ready to audit Alpha App" })).toBeInTheDocument();
    expect(screen.getByText(INTRO)).toBeInTheDocument();
    expect(screen.getByText("16 domains analysed")).toBeInTheDocument();
    expect(screen.getByText("Grade A++ to E per domain + overall")).toBeInTheDocument();
    expect(
      screen.getByText("Findings with severity, location and a suggested fix")
    ).toBeInTheDocument();
    expect(
      screen.getByText("edit the prompt of any domain in Configure prompts")
    ).toBeInTheDocument();
  });

  it("drops the vendor claims", () => {
    renderHero({ canConfigurePrompts: true });

    const text = document.body.textContent ?? "";
    expect(text).not.toContain("3 hours");
    expect(text).not.toContain("in parallel");
    expect(text).not.toContain("Grade A–F");
    expect(text).not.toContain("Fix these first");
    expect(text).not.toContain("custom rules and ignored paths");
  });

  it("canConfigurePrompts true: links Configure prompts first to the prompts page", () => {
    renderHero({ canConfigurePrompts: true });

    expect(screen.getByRole("link", { name: "Configure prompts first" })).toHaveAttribute(
      "href",
      "/projects/alpha-app/prompts"
    );
  });

  it("canConfigurePrompts false: no Configure prompts link, button or tip", () => {
    renderHero({ canConfigurePrompts: false });

    expect(screen.queryByRole("link", { name: /configure prompts/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /configure prompts/i })).toBeNull();
    expect(screen.queryByText(/configure prompts/i)).toBeNull();
    expect(screen.queryByText("TIP")).toBeNull();
    // The rest of the hero stays.
    expect(screen.getByText(INTRO)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run first audit" })).toBeInTheDocument();
  });

  it("canConfigurePrompts true without a slug: a disabled Configure prompts first button", () => {
    renderHero({ canConfigurePrompts: true, projectSlug: undefined });

    expect(screen.queryByRole("link", { name: /configure prompts/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Configure prompts first" })).toBeDisabled();
  });

  it("Run first audit calls onRun", () => {
    const { onRun } = renderHero();
    fireEvent.click(screen.getByRole("button", { name: "Run first audit" }));
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it("running: the Run first audit button is disabled", () => {
    renderHero({ running: true });
    expect(screen.getByRole("button", { name: "Run first audit" })).toBeDisabled();
  });
});

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// On a self-hosted instance nobody but the owner pays for
// tokens. The BYOK cards used to say managed projects run on "VibeAudit
// credit" and that "VibeAudit is not paying for those tokens"; they now name
// the instance key (ANTHROPIC_API_KEY) and the cap that protects it.

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import { AnthropicKeyCard } from "@/components/settings/anthropic-key-card";
import { ByokProjectCard } from "@/components/projects/byok-project-card";

const VENDOR_PAYS = /VibeAudit credit|VibeAudit is not paying|credits?\b|subscription|plan\b/i;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("BYOK copy on a self-hosted instance", () => {
  it("the account key card says other projects use the instance key", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ configured: false, masked: null, status: "missing" }),
    });

    const { container } = render(<AnthropicKeyCard />);

    expect(await screen.findByText("Not set")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Use your own key on BYOK projects. Other projects use the instance key (ANTHROPIC_API_KEY)."
      )
    ).toBeInTheDocument();
    expect(container.textContent).not.toMatch(VENDOR_PAYS);
  });

  it.each([
    [true, "Using your Anthropic key"],
    [false, "Using the instance key"],
  ])("the project card names who pays (useByok=%s)", (initialUseByok, state) => {
    const { container } = render(
      <ByokProjectCard projectId="p1" initialUseByok={initialUseByok} />
    );

    expect(screen.getByText(state)).toBeInTheDocument();
    expect(
      screen.getByText(
        "BYOK runs on your own key, so the project cap (which protects the instance key) does not apply."
      )
    ).toBeInTheDocument();
    expect(container.textContent).not.toMatch(VENDOR_PAYS);
  });
});

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A11y H-02: the key status error is announced and linked to the key field.

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { AnthropicKeyCard } from "@/components/settings/anthropic-key-card";

function mockStatus(body: unknown) {
  global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => body });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AnthropicKeyCard status error", () => {
  it("announces the error and links it to the key field", async () => {
    mockStatus({
      configured: true,
      masked: "sk-ant-...1234",
      status: "invalid",
      error: "Anthropic rejected this key",
    });
    render(<AnthropicKeyCard />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Anthropic rejected this key");
    const field = screen.getByLabelText("API key");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAttribute("aria-describedby", alert.id);
  });

  it("leaves the key field unmarked when the key has no error", async () => {
    mockStatus({ configured: true, masked: "sk-ant-...1234", status: "valid" });
    render(<AnthropicKeyCard />);

    expect(await screen.findByText("sk-ant-...1234")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const field = screen.getByLabelText("API key");
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(field).not.toHaveAttribute("aria-describedby");
  });
});

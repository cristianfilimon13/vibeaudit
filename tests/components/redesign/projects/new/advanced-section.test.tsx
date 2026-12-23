import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AdvancedSection } from "@/components/redesign/projects/new/advanced-section";

function Harness({ initialCap }: { initialCap: string }) {
  const [values, setValues] = useState({ monthlyUsdCap: initialCap, useByok: false });
  return (
    <AdvancedSection
      values={values}
      onChange={(patch) => setValues((current) => ({ ...current, ...patch }))}
    />
  );
}

beforeEach(() => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ usdEstimate: 12, usdLow: 6, usdHigh: 18, defaultCapUsd: 10 }),
  }) as typeof fetch;
});

describe("AdvancedSection — no default cap", () => {
  it("says the project gets no 30-day cap when the instance sets none", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ usdEstimate: 12, usdLow: 6, usdHigh: 18, defaultCapUsd: null }),
    }) as typeof fetch;
    render(<Harness initialCap="" />);
    fireEvent.click(screen.getByText(/^Advanced$/));

    expect(
      await screen.findByText("Estimated audit: ~$6.00–$18.00 · 30-day cap: none")
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).not.toHaveTextContent(/above your 30-day cap/);
  });

  it("shows the cap the user types", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ usdEstimate: 12, usdLow: 6, usdHigh: 18, defaultCapUsd: null }),
    }) as typeof fetch;
    render(<Harness initialCap="25" />);
    fireEvent.click(screen.getByText(/^Advanced$/));

    expect(
      await screen.findByText("Estimated audit: ~$6.00–$18.00 · 30-day cap: $25.00")
    ).toBeInTheDocument();
  });
});

// A $0 cap is a cap, not "no cap": POST /api/projects stores it and refuses an
// API auto-start with 402 CAP_EXCEEDED. Only null (or an empty field) is "none".
describe("AdvancedSection — a $0 cap", () => {
  it("shows a $0 instance default as $0.00 and warns about it", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ usdEstimate: 12, usdLow: 6, usdHigh: 18, defaultCapUsd: 0 }),
    }) as typeof fetch;
    render(<Harness initialCap="" />);
    fireEvent.click(screen.getByText(/^Advanced$/));

    expect(
      await screen.findByText("Estimated audit: ~$6.00–$18.00 · 30-day cap: $0.00")
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Estimate is above your 30-day cap. Raise the cap or use BYOK."
    );
  });

  it("shows a typed 0 as $0.00, not as no cap", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ usdEstimate: 12, usdLow: 6, usdHigh: 18, defaultCapUsd: null }),
    }) as typeof fetch;
    render(<Harness initialCap="0" />);
    fireEvent.click(screen.getByText(/^Advanced$/));

    expect(
      await screen.findByText("Estimated audit: ~$6.00–$18.00 · 30-day cap: $0.00")
    ).toBeInTheDocument();
  });
});

// A11y audit 2026-11-28 — M-03 and M-09. The cap warning appears while the
// user types in the cap field, so it must be announced. Its light red is
// 3.06:1 on the dark card, so it needs a dark variant.
describe("AdvancedSection — cap warning", () => {
  it("announces the warning in a live region that exists before the warning", async () => {
    render(<Harness initialCap="100" />);
    fireEvent.click(screen.getByText(/^Advanced$/));
    await screen.findByText(/Estimated audit/);

    const region = screen.getByRole("status");
    expect(region).not.toHaveTextContent(/above your 30-day cap/);

    fireEvent.change(screen.getByLabelText("30-day cap override"), { target: { value: "5" } });

    await waitFor(() => {
      expect(region).toHaveTextContent("Estimate is above your 30-day cap. Raise the cap or use BYOK.");
    });
    expect(screen.getByRole("status")).toBe(region);
  });

  it("keeps the warning readable in both themes", async () => {
    render(<Harness initialCap="5" />);
    fireEvent.click(screen.getByText(/^Advanced$/));

    const warning = await screen.findByText(/Estimate is above your 30-day cap/);
    expect(warning).toHaveClass("text-red-700", "dark:text-red-400");
    expect(within(screen.getByRole("status")).getByText(/above your 30-day cap/)).toBe(warning);
  });
});

// Save & run starts the first audit on the engine the super-admin picked, and
// the server checks the cap against that engine's price. The estimate here uses
// the same engine, so it does not contradict the server.
describe("AdvancedSection — the picked engine", () => {
  const values = { monthlyUsdCap: "", useByok: false };

  it("asks for the estimate of the picked engine and model, again when they change", async () => {
    const { rerender } = render(
      <AdvancedSection values={values} onChange={() => {}} engine="openrouter" engineModel="x-ai/grok-4.6" />
    );

    await waitFor(() =>
      expect(global.fetch).toHaveBeenLastCalledWith(
        "/api/audit/estimate-default?engine=openrouter&engineModel=x-ai%2Fgrok-4.6"
      )
    );

    rerender(
      <AdvancedSection values={values} onChange={() => {}} engine="openrouter" engineModel="openai/gpt-5.6-luna" />
    );
    await waitFor(() =>
      expect(global.fetch).toHaveBeenLastCalledWith(
        "/api/audit/estimate-default?engine=openrouter&engineModel=openai%2Fgpt-5.6-luna"
      )
    );

    rerender(<AdvancedSection values={values} onChange={() => {}} engine="claude_cli" />);
    await waitFor(() =>
      expect(global.fetch).toHaveBeenLastCalledWith("/api/audit/estimate-default?engine=claude_cli")
    );
  });

  it("does not show the old engine's estimate while the new one loads", async () => {
    const { rerender } = render(
      <AdvancedSection values={values} onChange={() => {}} engine="claude_cli" />
    );
    expect(
      await screen.findByText("Estimated audit: ~$6.00–$18.00 · 30-day cap: $10.00")
    ).toBeInTheDocument();

    global.fetch = vi.fn(() => new Promise<Response>(() => undefined)) as typeof fetch;
    rerender(
      <AdvancedSection values={values} onChange={() => {}} engine="openrouter" engineModel="x-ai/grok-4.6" />
    );

    expect(screen.getByText("Loading estimate…")).toBeInTheDocument();
    expect(screen.queryByText(/Estimated audit/)).toBeNull();
  });

  it("says the project uses BYOK when the box is on, and asks again when it changes", async () => {
    const { rerender } = render(
      <AdvancedSection values={{ ...values, useByok: true }} onChange={() => {}} />
    );
    await waitFor(() =>
      expect(global.fetch).toHaveBeenLastCalledWith("/api/audit/estimate-default?useByok=true")
    );

    rerender(
      <AdvancedSection values={{ ...values, useByok: true }} onChange={() => {}} engine="claude_api" />
    );
    await waitFor(() =>
      expect(global.fetch).toHaveBeenLastCalledWith(
        "/api/audit/estimate-default?engine=claude_api&useByok=true"
      )
    );

    rerender(<AdvancedSection values={values} onChange={() => {}} engine="claude_api" />);
    await waitFor(() =>
      expect(global.fetch).toHaveBeenLastCalledWith("/api/audit/estimate-default?engine=claude_api")
    );
  });

  it("asks for the default estimate when the wizard picks no engine", async () => {
    render(<AdvancedSection values={values} onChange={() => {}} />);

    await waitFor(() =>
      expect(global.fetch).toHaveBeenCalledWith("/api/audit/estimate-default")
    );
  });
});

import { beforeEach, describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectId: "p1",
    projectSlug: "p1",
    resolveRunId: (s: string) => s,
    resolveRunSlug: (id: string) => id,
  }),
}));

import { RunButton } from "@/components/audit/run-button";

const fetchMock = vi.hoisted(() => vi.fn());

function mockEstimateResponse(body: object, ok = true) {
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status: ok ? 200 : 500,
      headers: { "content-type": "application/json" },
    })
  );
}

describe("<RunButton>", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({}), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
    );
  });

  it("idle state — renders Run audit and calls onRun on click", () => {
    const onRun = vi.fn();
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={onRun}
      />
    );

    const btn = screen.getByRole("button", { name: /run audit/i });
    expect(btn).toBeInTheDocument();
    expect(btn).toHaveAttribute("data-state", "idle");

    fireEvent.click(btn);
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it("optimistic state — focusable but aria-disabled, shows running label, ignores click", () => {
    const onRun = vi.fn();
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic
        onRun={onRun}
      />
    );

    const btn = screen.getByRole("button");
    expect(btn).toHaveAttribute("data-state", "optimistic");
    // Not `disabled`: a disabled button drops the keyboard focus it has.
    expect(btn).toBeEnabled();
    expect(btn).toHaveAttribute("aria-disabled", "true");
    expect(btn).toHaveTextContent(/audit running/i);

    fireEvent.click(btn);
    expect(onRun).not.toHaveBeenCalled();
  });

  it("active RUNNING — a normal link to the run page, in the tab order", () => {
    const onRun = vi.fn();
    render(
      <RunButton
        projectId="p1"
        activeRun={{ id: "run-1", status: "RUNNING" }}
        justCompleted={null}
        optimistic={false}
        onRun={onRun}
      />
    );

    // The name starts with the visible label (WCAG 2.5.3).
    const link = screen.getByRole("link", { name: "Audit running… Open the audit" });
    expect(link).toHaveAttribute("href", "/projects/p1/runs/run-1");
    expect(link).not.toHaveAttribute("aria-disabled");
    expect(link).not.toHaveAttribute("tabindex");
    expect(link).toHaveTextContent(/audit running/i);
  });

  describe("focus while a run starts", () => {
    const base = { projectId: "p1", justCompleted: null, onRun: vi.fn() };

    it("stays on the button, then moves to the link of the new run", () => {
      const { rerender } = render(<RunButton {...base} activeRun={null} optimistic={false} />);
      const button = screen.getByRole("button", { name: "Run audit" });
      button.focus();
      fireEvent.click(button);

      rerender(<RunButton {...base} activeRun={null} optimistic />);
      expect(screen.getByRole("button", { name: /audit running/i })).toBe(button);
      expect(button).toHaveFocus();

      rerender(
        <RunButton {...base} activeRun={{ id: "run-1", status: "PENDING" }} optimistic={false} />
      );
      expect(screen.getByRole("link")).toHaveFocus();
    });

    it("does not take the focus from another control", () => {
      const { rerender } = render(
        <>
          <RunButton {...base} activeRun={null} optimistic={false} />
          <input aria-label="Other" />
        </>
      );
      fireEvent.click(screen.getByRole("button", { name: "Run audit" }));
      screen.getByLabelText("Other").focus();

      rerender(
        <>
          <RunButton
            {...base}
            activeRun={{ id: "run-1", status: "PENDING" }}
            optimistic={false}
          />
          <input aria-label="Other" />
        </>
      );

      expect(screen.getByLabelText("Other")).toHaveFocus();
    });

    it("does not move the focus when the run starts somewhere else", () => {
      const { rerender } = render(<RunButton {...base} activeRun={null} optimistic={false} />);

      rerender(
        <RunButton {...base} activeRun={{ id: "run-1", status: "PENDING" }} optimistic={false} />
      );

      expect(document.body).toHaveFocus();
    });
  });

  it("active REFINING — label changes to Refining…", () => {
    render(
      <RunButton
        projectId="p1"
        activeRun={{ id: "run-1", status: "REFINING" }}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
      />
    );

    expect(screen.getByRole("link")).toHaveTextContent(/refining/i);
  });

  it("active PENDING — label is Audit running…", () => {
    render(
      <RunButton
        projectId="p1"
        activeRun={{ id: "run-1", status: "PENDING" }}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
      />
    );

    expect(screen.getByRole("link")).toHaveTextContent(/audit running/i);
  });

  it("justCompleted state — green variant link with check icon", () => {
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={{ runId: "run-done" }}
        optimistic={false}
        onRun={vi.fn()}
      />
    );

    const link = screen.getByRole("link", { name: /audit complete/i });
    expect(link).toHaveAttribute("href", "/projects/p1/runs/run-done");
    expect(link).toHaveTextContent(/audit complete/i);
  });

  it("active PREPARING_INDEX — label is Audit preparing…", () => {
    render(
      <RunButton
        projectId="p1"
        activeRun={{ id: "run-1", status: "PREPARING_INDEX" }}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
      />
    );

    expect(screen.getByRole("link")).toHaveTextContent(/audit preparing/i);
  });

  it("active PREPARING_CLONE — label is Audit preparing…", () => {
    render(
      <RunButton
        projectId="p1"
        activeRun={{ id: "run-1", status: "PREPARING_CLONE" }}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
      />
    );

    expect(screen.getByRole("link")).toHaveTextContent(/audit preparing/i);
  });

  it("activeRun takes precedence over justCompleted", () => {
    render(
      <RunButton
        projectId="p1"
        activeRun={{ id: "run-active", status: "RUNNING" }}
        justCompleted={{ runId: "run-old" }}
        optimistic={false}
        onRun={vi.fn()}
      />
    );

    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "/projects/p1/runs/run-active");
  });

  it("first run opens the confirm dialog and starts only after confirm", async () => {
    mockEstimateResponse({
      usdLow: 1,
      usdHigh: 3,
      usdEstimate: 2,
      estimatedTokens: 858_000,
      basis: "model",
      isFirstRun: true,
    });
    const onRun = vi.fn();
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={onRun}
      />
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/projects/p1/runs/estimate"));
    fireEvent.click(screen.getByRole("button", { name: /run audit/i }));

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/858K tokens/i)).toBeInTheDocument();
    expect(onRun).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /^run audit$/i }));
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it("run 2+ shows passive estimate range and starts in one click", async () => {
    mockEstimateResponse({
      usdLow: 0.9,
      usdHigh: 1.4,
      usdEstimate: 1.1,
      estimatedTokens: 700_000,
      basis: "history",
      isFirstRun: false,
    });
    const onRun = vi.fn();
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={onRun}
      />
    );

    // The estimate sits next to the button, not in its label, so the button
    // keeps one width while the estimate loads or changes.
    const button = screen.getByRole("button", { name: /^run audit$/i });
    await waitFor(() => expect(button).toHaveAccessibleDescription("~$0.90-$1.40"));
    expect(screen.getByTestId("run-estimate")).toHaveTextContent("~$0.90-$1.40");
    fireEvent.click(button);

    expect(onRun).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("codex run 2+ shows token-only passive estimate without dollars", async () => {
    mockEstimateResponse({
      usdLow: null,
      usdHigh: null,
      usdEstimate: null,
      estimatedTokens: 700_000,
      basis: "history",
      isFirstRun: false,
    });
    const onRun = vi.fn();
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={onRun}
        estimateEngine="codex_cli"
      />
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/projects/p1/runs/estimate?engine=codex_cli"
      )
    );
    const button = screen.getByRole("button", { name: /^run audit$/i });
    await waitFor(() => expect(button).toHaveAccessibleDescription("~700K tokens"));

    expect(screen.getByTestId("run-estimate").textContent).not.toContain("$");
    fireEvent.click(button);
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it("rounds a large token estimate to two significant digits", async () => {
    mockEstimateResponse({
      usdLow: null,
      usdHigh: null,
      usdEstimate: null,
      estimatedTokens: 77_110_000,
      basis: "history",
      isFirstRun: false,
    });
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
        estimateEngine="claude_cli"
      />
    );

    expect(await screen.findByTestId("run-estimate")).toHaveTextContent("~77M tokens");
  });

  it("shows no estimate until one loads", () => {
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
      />
    );

    expect(screen.queryByTestId("run-estimate")).toBeNull();
    expect(screen.getByRole("button", { name: /^run audit$/i })).not.toHaveAttribute(
      "aria-describedby"
    );
  });

  it("openrouter estimate includes the selected model in the query string", async () => {
    mockEstimateResponse({
      usdLow: 0.9,
      usdHigh: 1.4,
      usdEstimate: 1.1,
      estimatedTokens: 700_000,
      basis: "history",
      isFirstRun: false,
    });

    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
        estimateEngine="openrouter"
        estimateModel="mimo/mimo-v2.5-pro"
      />
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/projects/p1/runs/estimate?engine=openrouter&model=mimo%2Fmimo-v2.5-pro"
      )
    );
  });

  it("comparative prop appends ?comparative=true to the estimate fetch", async () => {
    mockEstimateResponse({
      usdLow: 0.9,
      usdHigh: 1.4,
      usdEstimate: 1.1,
      estimatedTokens: 700_000,
      basis: "history",
      isFirstRun: false,
    });
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
        comparative
      />
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/projects/p1/runs/estimate?comparative=true"
      )
    );
  });

  it("omits the comparative param when not comparative (default standalone)", async () => {
    mockEstimateResponse({
      usdLow: 0.9,
      usdHigh: 1.4,
      usdEstimate: 1.1,
      estimatedTokens: 700_000,
      basis: "history",
      isFirstRun: false,
    });
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
      />
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/projects/p1/runs/estimate")
    );
  });

  it("renders the BYOK note in the first-run dialog", async () => {
    mockEstimateResponse({
      usdLow: 1,
      usdHigh: 3,
      usdEstimate: 2,
      estimatedTokens: 858_000,
      basis: "model",
      isFirstRun: true,
    });
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
        useByok
      />
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: /run audit/i }));

    expect(screen.getByText(/billed to your Anthropic key/i)).toBeInTheDocument();
  });

  it("codex first run dialog is token-only and hides dollar cap copy", async () => {
    mockEstimateResponse({
      usdLow: null,
      usdHigh: null,
      usdEstimate: null,
      estimatedTokens: 858_000,
      basis: "model",
      isFirstRun: true,
    });
    render(
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
        useByok
        effectiveCapUsd={5}
        estimateEngine="codex_cli"
      />
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: /run audit/i }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(/858K tokens/i);
    expect(dialog).toHaveTextContent(/No dollar cost for this engine/i);
    expect(dialog).not.toHaveTextContent(/billed to your Anthropic key/i);
    expect(dialog.textContent).not.toContain("$");
  });

  it("estimates the branch of the next run, and again when it changes", async () => {
    const button = (branch: string | null) => (
      <RunButton
        projectId="p1"
        activeRun={null}
        justCompleted={null}
        optimistic={false}
        onRun={vi.fn()}
        comparative
        branch={branch}
      />
    );
    const { rerender } = render(button(null));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenLastCalledWith("/api/projects/p1/runs/estimate?comparative=true")
    );

    rerender(button("fix/auth"));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/projects/p1/runs/estimate?comparative=true&branch=fix%2Fauth"
      )
    );
  });
});

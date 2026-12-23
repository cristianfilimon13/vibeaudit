import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import PromptsClient from "@/app/(dashboard)/projects/[projectSlug]/prompts/prompts-client";
import { ProjectRouteProvider } from "@/components/routing/project-route-provider";
import { DOMAIN_META } from "@/lib/domain-labels";

const PROJECT_ID = "proj-1";
const ENDPOINT = `/api/projects/${PROJECT_ID}/prompt-configs`;

const ERROR_TEXT = "Couldn't load prompts.";
const EMPTY_TEXT =
  "No active audit prompts. To load the 16 audit prompts, run npm run db:seed. The seed keeps a switched-off prompt off: to turn it back on, run npm run db:studio and set active to true on its AuditPrompt row.";
const NOT_ADAPTED_TEXT =
  "No adapted prompts yet. Custom prompts take precedence; missing project prompts are generated when an audit starts.";
const OLD_EMPTY_TEXT = "No prompts yet. Generate prompts from the project page first.";

interface PromptRow {
  auditPromptId: string;
  domain: string;
  name: string;
  baseContent: string;
  adaptedContent: string | null;
  userContent: string | null;
  configId: string | null;
  updatedAt: string | null;
}

const DOMAINS = Object.keys(DOMAIN_META);

// Case (3): the 16 active prompts, no adapted content, one saved custom prompt.
function sixteenRowsOneCustom(): PromptRow[] {
  return DOMAINS.map((domain, index) => ({
    auditPromptId: `ap-${domain}`,
    domain,
    name: `${domain} audit`,
    baseContent: `Base template for ${domain}`,
    adaptedContent: null,
    userContent: index === 0 ? "My own security prompt" : null,
    configId: index === 0 ? "cfg-1" : null,
    updatedAt: index === 0 ? "2026-11-20T10:00:00.000Z" : null,
  }));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPage() {
  return render(
    <ProjectRouteProvider
      projectId={PROJECT_ID}
      projectSlug="alpha-app"
      runSlugToId={{}}
      runIdToSlug={{}}
    >
      <PromptsClient />
    </ProjectRouteProvider>
  );
}

/** The element whose own text (code children included) reads exactly `text`. */
function byFullText(text: string) {
  return (_content: string, element: Element | null) =>
    element?.tagName === "P" && element.textContent === text;
}

describe("PromptsClient load states", () => {
  it("uses the saved override for the badge, editor and dirty state when PATCH clears a heading", async () => {
    const row = { ...sixteenRowsOneCustom()[0], adaptedContent: "Adapted checks" };
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [row] }))
      .mockResolvedValueOnce(jsonResponse({ userContent: null }));
    renderPage();

    const input = await screen.findByLabelText("Custom prompt");
    expect(screen.getByText("Custom")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "## Prompt" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getAllByText("AI Generated")).toHaveLength(2));
    expect(screen.queryByText("Custom")).not.toBeInTheDocument();
    expect(input).toHaveValue("");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Reset to AI" })).not.toBeInTheDocument();
  });

  it("shows an error with Retry, and no empty-list text, on HTTP 500", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "Internal server error" }, 500));
    renderPage();

    expect(await screen.findByRole("alert")).toHaveTextContent(ERROR_TEXT);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText(byFullText(EMPTY_TEXT))).not.toBeInTheDocument();
    expect(screen.queryByText(OLD_EMPTY_TEXT)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(ENDPOINT);
  });

  it("shows the same error when fetch rejects", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderPage();

    expect(await screen.findByRole("alert")).toHaveTextContent(ERROR_TEXT);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText(byFullText(EMPTY_TEXT))).not.toBeInTheDocument();
    expect(screen.queryByText(OLD_EMPTY_TEXT)).not.toBeInTheDocument();
  });

  it("loads the list when Retry succeeds after an error", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: "Internal server error" }, 500))
      .mockResolvedValueOnce(jsonResponse({ data: sixteenRowsOneCustom() }));
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Security")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(ENDPOINT);
  });

  it("names the seed, and the way back for a switched-off prompt, when no audit prompt is active", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    renderPage();

    const empty = await screen.findByText(byFullText(EMPTY_TEXT));
    expect(within(empty).getByText("npm run db:seed").tagName).toBe("CODE");
    expect(within(empty).getByText("npm run db:studio").tagName).toBe("CODE");
    expect(screen.queryByText(OLD_EMPTY_TEXT)).not.toBeInTheDocument();
    expect(screen.queryByText(NOT_ADAPTED_TEXT)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("explains the missing adapted prompts when no row has adaptedContent, with a custom prompt saved", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: sixteenRowsOneCustom() }));
    renderPage();

    expect(await screen.findByText(NOT_ADAPTED_TEXT)).toBeInTheDocument();
    for (const domain of DOMAINS) {
      expect(screen.getByText(DOMAIN_META[domain].label)).toBeInTheDocument();
    }
    // The saved custom prompt still shows as custom.
    expect(screen.getAllByText("Custom")).toHaveLength(1);
    expect(screen.queryByText(byFullText(EMPTY_TEXT))).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("drops the note when a row has adaptedContent", async () => {
    const rows = sixteenRowsOneCustom();
    rows[1] = { ...rows[1], adaptedContent: "Adapted for this project" };
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: rows }));
    renderPage();

    expect(await screen.findByText("Architecture")).toBeInTheDocument();
    expect(screen.queryByText(NOT_ADAPTED_TEXT)).not.toBeInTheDocument();
  });

  it("shows the error, not the empty list, when a 200 body has no data array", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));
    renderPage();

    expect(await screen.findByRole("alert")).toHaveTextContent(ERROR_TEXT);
    expect(screen.queryByText(byFullText(EMPTY_TEXT))).not.toBeInTheDocument();
  });

  it("uses the subtitle that claims no AI generation", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    renderPage();

    expect(await screen.findByText("Customize audit prompts per domain")).toBeInTheDocument();
    expect(screen.queryByText(/AI-generated/)).not.toBeInTheDocument();
  });

  it("offers no prompt generation, with or without prompts", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: sixteenRowsOneCustom() }));
    renderPage();

    expect(await screen.findByText(NOT_ADAPTED_TEXT)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /generate prompts/i })
    ).not.toBeInTheDocument();
  });
});

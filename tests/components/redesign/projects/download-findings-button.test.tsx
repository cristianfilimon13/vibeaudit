import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// "Download findings" opens a dialog where you tick the severities to
// export. Every download button in the app uses it: the run export (zip) or,
// with `domain`, one domain's Markdown report. Each severity shows its count in the export; a severity with 0
// findings is disabled. Every available severity is ticked by default; "All"
// ticks or clears them at once.

const { triggerEndpointDownloadMock } = vi.hoisted(() => ({
  triggerEndpointDownloadMock: vi.fn(),
}));

vi.mock("@/lib/audit-export", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit-export")>();
  return { ...original, triggerEndpointDownload: triggerEndpointDownloadMock };
});

import { EndpointDownloadError } from "@/lib/audit-export";
import { DownloadFindingsButton } from "@/components/redesign/projects/download-findings-button";

const COUNTS_URL = "/api/runs/run-1/export/severity-counts";
// Like the current project: no CRITICAL finding.
const COUNTS = { CRITICAL: 0, HIGH: 4, MEDIUM: 7, LOW: 2, INFO: 1 };

const fetchMock = vi.fn();

function serveCounts(counts: Record<string, number> | null, url = COUNTS_URL) {
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    if (String(input) !== url) throw new Error(`Unexpected fetch: ${String(input)}`);
    if (!counts) return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
    return new Response(JSON.stringify({ counts }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
}

beforeEach(() => {
  triggerEndpointDownloadMock.mockReset();
  triggerEndpointDownloadMock.mockResolvedValue(undefined);
  fetchMock.mockReset();
  serveCounts(COUNTS);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function checkbox(name: string): HTMLInputElement {
  return screen.getByRole("checkbox", { name: new RegExp(`^${name}\\b`) }) as HTMLInputElement;
}

function downloadButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: /^download$/i }) as HTMLButtonElement;
}

// Opens the dialog and waits for the counts.
async function openDialog() {
  render(<DownloadFindingsButton runId="run-1" runNumber={3} />);
  fireEvent.click(screen.getByRole("button", { name: "Download findings" }));
  await screen.findByRole("checkbox", { name: "Critical (0 findings)" });
  return screen.getByRole("dialog");
}

const AVAILABLE = ["High", "Medium", "Low", "Info"];

// A11y M-02 (2026-12-01 audit): the destructive token on its 10% tint is
// 4.16:1 in light mode.
it("shows a failed download in the alert text that keeps its contrast", async () => {
  triggerEndpointDownloadMock.mockRejectedValue(new Error("offline"));
  await openDialog();

  fireEvent.click(downloadButton());

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveClass("text-red-700", "dark:text-destructive");
  expect(alert).not.toHaveClass("text-destructive");
});

describe("DownloadFindingsButton", () => {
  it("shows the count of each severity in the export", async () => {
    expect(screen.queryByRole("dialog")).toBeNull();

    const dialog = await openDialog();

    expect(fetchMock).toHaveBeenCalledWith(COUNTS_URL);
    expect(dialog).toHaveTextContent("run #3");
    expect(checkbox("High")).toHaveAccessibleName("High (4 findings)");
    expect(checkbox("Medium")).toHaveAccessibleName("Medium (7 findings)");
    expect(checkbox("Info")).toHaveAccessibleName("Info (1 finding)");
  });

  it("disables and clears a severity with 0 findings; ticks the others", async () => {
    await openDialog();

    expect(checkbox("Critical")).toBeDisabled();
    expect(checkbox("Critical").checked).toBe(false);
    for (const name of AVAILABLE) {
      expect(checkbox(name)).toBeEnabled();
      expect(checkbox(name).checked).toBe(true);
    }
    expect(checkbox("All").checked).toBe(true);
    expect(checkbox("All").indeterminate).toBe(false);
  });

  it("with every available severity ticked, downloads the unfiltered export and closes", async () => {
    await openDialog();

    fireEvent.click(downloadButton());

    expect(triggerEndpointDownloadMock).toHaveBeenCalledWith("/api/runs/run-1/export");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("All clears and ticks only the available severities", async () => {
    await openDialog();

    fireEvent.click(checkbox("All"));
    for (const name of AVAILABLE) {
      expect(checkbox(name).checked).toBe(false);
    }
    expect(downloadButton()).toBeDisabled();

    fireEvent.click(checkbox("All"));
    for (const name of AVAILABLE) {
      expect(checkbox(name).checked).toBe(true);
    }
    expect(checkbox("Critical").checked).toBe(false);
  });

  it("downloads only the ticked severities", async () => {
    await openDialog();

    fireEvent.click(checkbox("Low"));
    fireEvent.click(checkbox("Info"));

    expect(checkbox("All").checked).toBe(false);
    expect(checkbox("All").indeterminate).toBe(true);
    fireEvent.click(downloadButton());

    expect(triggerEndpointDownloadMock).toHaveBeenCalledWith(
      "/api/runs/run-1/export?severity=HIGH,MEDIUM",
    );
  });

  it("ticking the last available severity by hand ticks All", async () => {
    await openDialog();

    fireEvent.click(checkbox("Info"));
    expect(checkbox("All").checked).toBe(false);
    fireEvent.click(checkbox("Info"));

    expect(checkbox("All").checked).toBe(true);
  });

  it("without counts, keeps every severity available and says the counts are missing", async () => {
    serveCounts(null);
    render(<DownloadFindingsButton runId="run-1" runNumber={3} />);
    fireEvent.click(screen.getByRole("button", { name: "Download findings" }));

    expect(await screen.findByText(/couldn't load the counts/i)).toBeInTheDocument();
    for (const name of ["Critical", ...AVAILABLE]) {
      expect(checkbox(name)).toHaveAccessibleName(name);
      expect(checkbox(name)).toBeEnabled();
      expect(checkbox(name).checked).toBe(true);
    }
  });

  it("a 404 says the run has no findings at those severities and keeps the dialog open", async () => {
    triggerEndpointDownloadMock.mockRejectedValue(new EndpointDownloadError(404));
    await openDialog();
    fireEvent.click(checkbox("All"));
    fireEvent.click(checkbox("Info"));

    fireEvent.click(downloadButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Run #3 has no findings at the selected severities.",
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("any other failure shows a generic error", async () => {
    triggerEndpointDownloadMock.mockRejectedValue(new EndpointDownloadError(500));
    await openDialog();

    fireEvent.click(downloadButton());

    expect(await screen.findByRole("alert")).toHaveTextContent("Download failed. Try again.");
  });

  it("says that the archive of a partial audit holds the domains that were not audited", async () => {
    render(<DownloadFindingsButton runId="run-1" runNumber={3} partialArchive />);
    fireEvent.click(screen.getByRole("button", { name: "Download findings" }));

    expect(
      await screen.findByText(
        "This audit is partial. The archive also includes the domains that were not audited."
      )
    ).toBeInTheDocument();
  });

  it("promises the grade only for the audited domains of a partial audit", async () => {
    render(<DownloadFindingsButton runId="run-1" runNumber={3} partialArchive />);
    fireEvent.click(screen.getByRole("button", { name: "Download findings" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("The report of an audited domain keeps the grade");
    expect(dialog).not.toHaveTextContent("Each report keeps the grade");
  });

  it("promises no grade for a domain that was not audited", async () => {
    render(<DownloadFindingsButton runId="run-1" runNumber={3} domain="DEVOPS" notAudited />);
    fireEvent.click(screen.getByRole("button", { name: "Download findings" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("The audit of this domain did not finish, so the report has no grade.");
    expect(dialog).not.toHaveTextContent("keeps the grade");
  });

  it("says nothing about a partial audit by default", async () => {
    const dialog = await openDialog();

    expect(dialog).not.toHaveTextContent(/partial/i);
  });

  it("takes a custom label for the button", () => {
    render(<DownloadFindingsButton runId="run-1" runNumber={3} label="Download all findings" />);

    expect(screen.getByRole("button", { name: "Download all findings" })).toBeInTheDocument();
  });

  it("without a run number, says 'this run'", async () => {
    triggerEndpointDownloadMock.mockRejectedValue(new EndpointDownloadError(404));
    render(<DownloadFindingsButton runId="run-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Download findings" }));
    await screen.findByRole("checkbox", { name: "Critical (0 findings)" });

    expect(screen.getByRole("dialog")).toHaveTextContent("from this run");
    fireEvent.click(downloadButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This run has no findings at the selected severities.",
    );
  });
});

describe("DownloadFindingsButton with a domain", () => {
  const DOMAIN_COUNTS_URL = "/api/runs/run-1/export/severity-counts?domain=SECURITY";

  async function openDomainDialog() {
    serveCounts(COUNTS, DOMAIN_COUNTS_URL);
    render(<DownloadFindingsButton runId="run-1" runNumber={3} domain="SECURITY" />);
    fireEvent.click(screen.getByRole("button", { name: "Download findings" }));
    await screen.findByRole("checkbox", { name: "Critical (0 findings)" });
    return screen.getByRole("dialog");
  }

  it("counts only that domain and names it in the dialog", async () => {
    const dialog = await openDomainDialog();

    expect(fetchMock).toHaveBeenCalledWith(DOMAIN_COUNTS_URL);
    expect(dialog).toHaveTextContent("Security");
    expect(dialog).not.toHaveTextContent("zip");
  });

  it("with every available severity ticked, downloads the whole domain report", async () => {
    await openDomainDialog();

    fireEvent.click(downloadButton());

    expect(triggerEndpointDownloadMock).toHaveBeenCalledWith(
      "/api/runs/run-1/export?domain=SECURITY",
    );
  });

  it("downloads the domain report filtered to the ticked severities", async () => {
    await openDomainDialog();

    fireEvent.click(checkbox("Low"));
    fireEvent.click(checkbox("Info"));
    fireEvent.click(downloadButton());

    expect(triggerEndpointDownloadMock).toHaveBeenCalledWith(
      "/api/runs/run-1/export?domain=SECURITY&severity=HIGH,MEDIUM",
    );
  });

  it("a 404 names the domain", async () => {
    triggerEndpointDownloadMock.mockRejectedValue(new EndpointDownloadError(404));
    await openDomainDialog();

    fireEvent.click(downloadButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Run #3 has no Security findings at the selected severities.",
    );
  });
});

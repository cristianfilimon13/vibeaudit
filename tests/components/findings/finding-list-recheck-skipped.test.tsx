import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";

import { FindingList } from "@/components/findings/finding-list";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("@/components/accepted-risks/mark-as-accepted-risk-modal", () => ({
  MarkAsAcceptedRiskModal: () => null,
}));

const finding = {
  id: "f1",
  severity: "HIGH",
  status: "RESOLVED",
  title: "Raw query",
  description: "Raw query description",
  filePath: "src/db.ts",
  lineNumber: 12,
  codeSnippet: null,
  suggestion: "Fix it.",
  category: "Security",
  findingRef: "f1",
  lineageStatus: null,
};

// The user changes the finding while the check runs: the server keeps that
// change and skips the verdict, so the verdict must not be announced.
describe("FindingList — a verdict the server skipped", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it.each(["FIXED", "STILL_PRESENT", "PARTIALLY_FIXED"])(
    "says the finding changed and refreshes it (%s)",
    async (verdict) => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          checked: 1,
          verified: 0,
          regressed: 0,
          partial: 0,
          skipped: 1,
          failed: 0,
          results: [{ findingId: "f1", verdict, confidence: "HIGH", reasoning: "x", failed: false }],
          notice: "The re-check read the last commit. Uncommitted changes are not included.",
        }),
      }) as unknown as typeof fetch;
      const onUpdate = vi.fn();
      render(<FindingList runId="run-1" findings={[finding]} onUpdate={onUpdate} githubAppEnabled={false} />);

      fireEvent.click(screen.getByRole("button", { name: /verify/i }));

      await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
      expect(toast.info).toHaveBeenCalledTimes(1);
      expect(toast.info).toHaveBeenCalledWith(
        "This finding changed during the re-check, so the verdict was not applied."
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    }
  );

  // The check failed, then the server could not save the failure because the
  // finding changed: the failure is what the user must see.
  it("shows the failure of a failed check whose record was skipped", async () => {
    const reasoning = "Automated re-verification failed. The details are in the server log.";
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        checked: 1,
        verified: 0,
        regressed: 0,
        partial: 0,
        skipped: 1,
        failed: 0,
        results: [
          { findingId: "f1", verdict: "STILL_PRESENT", confidence: "LOW", reasoning, failed: true },
        ],
      }),
    }) as unknown as typeof fetch;
    const onUpdate = vi.fn();
    render(<FindingList runId="run-1" findings={[finding]} onUpdate={onUpdate} githubAppEnabled={false} />);

    fireEvent.click(screen.getByRole("button", { name: /verify/i }));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(
      "Re-check failed. The finding keeps its status.",
      expect.objectContaining({ description: reasoning })
    );
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("still announces an applied verdict", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        skipped: 0,
        results: [{ findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "x", failed: false }],
      }),
    }) as unknown as typeof fetch;
    const onUpdate = vi.fn();
    render(<FindingList runId="run-1" findings={[finding]} onUpdate={onUpdate} githubAppEnabled={false} />);

    fireEvent.click(screen.getByRole("button", { name: /verify/i }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Finding verified as fixed"));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(toast.info).not.toHaveBeenCalled();
  });
});

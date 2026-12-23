import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Every place that toasts a refused re-check or launch gets the "GitHub App
// on" signal. With the App off, no GitHub sign-in is registered, so the toast
// says the App is off and offers no Connect / Reconnect GitHub.

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("@/components/accepted-risks/mark-as-accepted-risk-modal", () => ({
  MarkAsAcceptedRiskModal: () => null,
}));

import { BulkFindingActions } from "@/components/audit/bulk-finding-actions";
import { FindingList } from "@/components/findings/finding-list";
import {
  ProjectRouteProvider,
  useProjectRoute,
} from "@/components/routing/project-route-provider";

type ToastOptions = { action?: { label: string } } | undefined;

function lastErrorToast() {
  return vi.mocked(toast.error).mock.calls.at(-1) as unknown as [string, ToastOptions];
}

function json(body: unknown, ok: boolean) {
  return Promise.resolve({ ok, status: ok ? 200 : 409, json: async () => body });
}

const resolvedFinding = {
  id: "resolved",
  severity: "HIGH",
  status: "RESOLVED",
  title: "Resolved finding",
  description: "Resolved finding description",
  filePath: "src/app/page.tsx",
  lineNumber: 12,
  codeSnippet: null,
  suggestion: "Fix it.",
  category: "Security",
  findingRef: "resolved",
};

const actionableSummary = {
  visibleByStatus: { OPEN: 0, RESOLVED: 5, FIXED: 0, ACCEPTED_RISK: 0, FALSE_POSITIVE: 0 },
  eligible: { markAllAsResolved: 0, recheckResolved: 5 },
};

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("FindingList Verify refused for a GitHub sign-in", () => {
  beforeEach(() => {
    global.fetch = vi.fn(() => json({ error: "github_not_linked" }, false)) as unknown as typeof fetch;
  });

  it("says the App is off and offers no sign-in when the App is off", async () => {
    render(<FindingList runId="run-1" findings={[resolvedFinding]} githubAppEnabled={false} />);

    fireEvent.click(screen.getByRole("button", { name: /verify/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const [message, options] = lastErrorToast();
    expect(message).toMatch(/GitHub App is off/i);
    expect(options?.action).toBeUndefined();
  });

  it("offers Connect GitHub when the App is on", async () => {
    render(<FindingList runId="run-1" findings={[resolvedFinding]} githubAppEnabled />);

    fireEvent.click(screen.getByRole("button", { name: /verify/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(lastErrorToast()[1]?.action?.label).toBe("Connect GitHub");
  });
});

describe("BulkFindingActions re-check refused for a GitHub sign-in", () => {
  beforeEach(() => {
    global.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/status-summary")) return json(actionableSummary, true);
      if (url.endsWith("/rescan") && init?.method === "POST") {
        return json({ error: "github_reauth_required" }, false);
      }
      return json({ error: "unexpected" }, false);
    }) as unknown as typeof fetch;
  });

  async function recheckResolved() {
    fireEvent.keyDown(screen.getByRole("button", { name: /bulk actions/i }), { key: "Enter" });
    await screen.findByText("5 resolved findings only");
    fireEvent.click(screen.getByRole("menuitem", { name: /re-check resolved/i }));
    fireEvent.click(await screen.findByRole("button", { name: /re-check 5 resolved/i }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
  }

  it("says the App is off and offers no sign-in when the App is off", async () => {
    render(<BulkFindingActions runId="run-1" githubAppEnabled={false} />);

    await recheckResolved();

    const [message, options] = lastErrorToast();
    expect(message).toMatch(/GitHub App is off/i);
    expect(options?.action).toBeUndefined();
  });

  it("offers Reconnect GitHub when the App is on", async () => {
    render(<BulkFindingActions runId="run-1" githubAppEnabled />);

    await recheckResolved();

    expect(lastErrorToast()[1]?.action?.label).toBe("Reconnect GitHub");
  });
});

// The run and domain pages read the signal from the project route, which the
// server layout fills from the instance settings.
describe("useProjectRoute", () => {
  function Probe() {
    const { githubAppEnabled } = useProjectRoute();
    return <p>{githubAppEnabled ? "App on" : "App off"}</p>;
  }

  it.each([
    [true, "App on"],
    [false, "App off"],
  ])("gives the pages githubAppEnabled=%s from the layout", (githubAppEnabled, text) => {
    render(
      <ProjectRouteProvider
        projectId="project-1"
        projectSlug="project-1"
        runSlugToId={{}}
        runIdToSlug={{}}
        githubAppEnabled={githubAppEnabled}
      >
        <Probe />
      </ProjectRouteProvider>
    );

    expect(screen.getByText(text)).toBeInTheDocument();
  });
});

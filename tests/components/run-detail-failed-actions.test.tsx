import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import RunDetailPage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/page";
import { ProjectRouteProvider } from "@/components/routing/project-route-provider";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useParams: () => ({ runSlug: "2026-06-18" }),
  useRouter: () => ({ push }),
}));
vi.mock("@/components/redesign", () => ({ useSidebar: () => ({ setContext: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/audit/run-switcher", () => ({ RunSwitcher: () => null }));
vi.mock("@/components/findings/finding-list", () => ({ FindingList: () => null }));
vi.mock("@/components/reports/markdown-report", () => ({ MarkdownReport: () => null }));

const launch = vi.fn();
const destination = { id: "new-id", slug: "2026-06-19" };
const reportUrl = "/projects/acme/runs/2026-06-18";

function result(domain: string, grade: string | null = null, markdownRaw = "# Report", domainFailed = false) {
  return {
    id: domain,
    grade, score: null, markdownRaw, domainFailed, tokensUsed: 12, durationMs: 100,
    auditPrompt: { name: domain, domain },
    _count: { findings: 0 },
    severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
    sourceCounts: { LLM: 0, STATIC_ANALYZER: 0 },
  };
}

function showRun(fields: Record<string, unknown> = {}, known = true) {
  const run = {
    id: "old-id", runNumber: 1, status: "FAILED", branch: "feature/login",
    failedPhase: null, retryCount: 0, engine: "codex_cli", overallGrade: null,
    errorMessage: "The audit timed out.", expectedDomainCount: 1, currentPhase: 1,
    createdAt: "2026-06-18T12:00:00Z", startedAt: "2026-06-18T12:01:00Z",
    completedAt: "2026-06-18T12:02:00Z", project: { id: "p1", name: "Acme", _count: { auditRuns: 1 } },
    results: [result("SECURITY", "B", "# Security")], staticAnalyzerRuns: [],
    costSummary: {
      actualCostMode: "none", actualCostUsd: null, estimatedCostUsd: null, estimatedTokens: null,
      estimatedCostLowUsd: null, estimatedCostHighUsd: null, estimateBasis: null,
      totalTokens: 12, durationMs: 100, domainCount: 1, engine: "codex_cli",
    },
    activeDomains: ["SECURITY"], ...fields,
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo, init?: RequestInit) => {
    if (init?.method === "POST") return launch(input, init);
    if (String(input).includes("/findings/status-summary")) {
      return Response.json({
        visibleByStatus: { OPEN: 0, RESOLVED: 0, FIXED: 0, ACCEPTED_RISK: 0, FALSE_POSITIVE: 0 },
        eligible: { markAllAsResolved: 0, recheckResolved: 0 },
      });
    }
    if (String(input) === "/api/runs/old-id") return Response.json(run);
    return Response.json({ data: [] });
  }));
  render(
    <ProjectRouteProvider projectId="p1" projectSlug="acme" githubAppEnabled
      runSlugToId={known ? { "2026-06-18": "old-id", "2026-06-19": "new-id" } : { "2026-06-18": "old-id" }}
      runIdToSlug={{ "old-id": "2026-06-18" }}>
      <RunDetailPage />
    </ProjectRouteProvider>
  );
}

beforeEach(() => {
  launch.mockReset();
  push.mockClear();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(() => vi.unstubAllGlobals());

it.each(["feature/login", null, undefined])("starts one fresh run for branch %s even with every grade", async (branch) => {
  let answer!: (res: Response) => void;
  launch.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
  showRun({ branch });
  const button = await screen.findByRole("button", { name: "Start a new run" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(launch).toHaveBeenCalledExactlyOnceWith("/api/projects/p1/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(branch ? { branch } : {}),
  });
  answer(Response.json(destination, { status: 201 }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/projects/acme/runs/2026-06-19"));
  expect(screen.queryByText("Audit pending")).toBeNull();
});

it.each([true, false])("links an existing run without leaving this report (known slug %s)", async (known) => {
  launch.mockResolvedValueOnce(Response.json({ ...destination, existing: true }));
  showRun({}, known);
  fireEvent.click(await screen.findByRole("button", { name: "Start a new run" }));
  expect(await screen.findByText(/This project already has an active audit\./)).toBeVisible();
  expect(screen.getByRole("link", { name: "View run" })).toHaveAttribute("href", "/projects/acme/runs/2026-06-19");
  expect(push).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledOnce();
});

it.each([
  [402, { code: "CAP_EXCEEDED", error: "Project cap exceeded" }, "Project cap exceeded"],
  [409, { error: "audit_in_progress" }, "This project is busy"],
  [403, { error: "github_reauth_required" }, "Your GitHub sign-in expired"],
  [201, { slug: "../settings", id: "oops" }, "Couldn't start the audit. Try again."],
  [200, {}, "Couldn't start the audit. Try again."],
])("explains refusal or invalid response %s inline", async (status, body, expected) => {
  launch.mockResolvedValueOnce(Response.json(body, { status }));
  showRun();
  const button = await screen.findByRole("button", { name: "Start a new run" });
  fireEvent.click(button);
  const message = await screen.findByText(expected, { exact: false });
  expect(message).toHaveAttribute("role", "alert");
  expect(button).toHaveAttribute("aria-describedby", message.id);
  expect(push).not.toHaveBeenCalled();
});

it.each([
  [1, "Partial audit · 2 of 3 domains audited. Security failed."],
  [2, "Partial audit · 2 of 4 domains audited. Security and Code Quality failed."],
])("links each of %i failed domains, without starting an audit", async (count, message) => {
  const failures = [
    result("SECURITY", "A", "# SECURITY Audit Failed\n\nError: timeout", true),
    result("CODE_QUALITY", null, "# CODE_QUALITY Audit Failed\n\nError: timeout", true),
  ].slice(0, count);
  showRun({
    status: "COMPLETED", errorMessage: null, expectedDomainCount: count + 2,
    results: [...failures, result("DEVOPS", "C"), result("TESTING", "B", "# Report quoting Audit Failed")],
    coverage: {
      basis: "plan", planned: count + 2, evaluated: 2, complete: false,
      notEvaluated: failures.map((r) => ({ domain: r.auditPrompt.domain, outcome: "FAILED" })),
    },
  });
  const links = await screen.findByRole("list", { name: "Domains that were not audited" });
  expect(within(links).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(
    failures.map((r) => reportUrl + "/domains/" + r.auditPrompt.domain.toLowerCase())
  );
  expect(links.parentElement).toHaveTextContent(message);
  // One message about the failures, not a second banner.
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText(/domains? failed\./)).toBeNull();
  expect(screen.queryByText(/Clean bill of health/)).toBeNull();
  expect(screen.queryByRole("button", { name: /Retry .*failed|Start a new run/ })).toBeNull();
  expect(launch).not.toHaveBeenCalled();
});

it.each(["COMPLETED", "CANCELED", "PENDING"])("keeps the normal actions for %s", async (status) => {
  showRun({ status, errorMessage: null });
  await screen.findByRole("heading", { name: "Domains" });
  expect(screen.queryByRole("button", { name: "Start a new run" })).toBeNull();
  expect(screen.queryByText(/domains? failed/i)).toBeNull();
});

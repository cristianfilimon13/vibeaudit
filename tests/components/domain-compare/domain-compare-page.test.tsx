import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { comparisonFixture, fixture } from "../../../design-system/reference/domain-compare/fixture";
import DomainComparePage from "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/compare/page";

const route = vi.hoisted(() => ({
  runSlug: "run-24",
  query: "",
  replace: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ runSlug: route.runSlug, domain: "accessibility" }),
  useSearchParams: () => new URLSearchParams(route.query),
  useRouter: () => ({ replace: route.replace }),
  notFound: () => { throw new Error("notFound"); },
}));

vi.mock("@/components/routing/project-route-provider", () => ({
  useProjectRoute: () => ({
    projectSlug: "shopfront",
    resolveRunId: (slug: string) => `internal-${slug}`,
  }),
}));

const fetchMock = vi.fn<typeof fetch>();
const olderId = fixture.defaultOlderId;
const otherId = fixture.otherOlderId;
const completed = comparisonFixture(olderId, "matched");
const other = comparisonFixture(otherId, "matched");
const failed = comparisonFixture(olderId, "failed").data!;
const none = {
  ...failed,
  match: { ...failed.match, status: "NONE", trigger: null, errorCode: null, retryable: false },
};
const apiPath = "/api/runs/internal-run-24/domains/ACCESSIBILITY";
const domainPath = "/projects/shopfront/runs/run-24/domains/accessibility";

function postRequests() {
  return fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const response = new Promise<Response>((done) => { resolve = done; });
  return { response, resolve: (body: unknown) => resolve(Response.json(body)) };
}

async function advancePoll() {
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
}

beforeEach(() => {
  route.runSlug = "run-24";
  route.query = "";
  route.replace.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("domain comparison page", () => {
  it("defaults to the latest history entry and replaces the selection in the URL", async () => {
    route.query = "tab=details";
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(completed.data))
      .mockResolvedValueOnce(Response.json(other.data));

    const { rerender } = render(<DomainComparePage />);
    expect(await screen.findByRole("heading", { name: "Still there" })).toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      apiPath + "/history", apiPath + `/compare/${olderId}`,
    ]);

    fireEvent.click(within(screen.getByRole("complementary", { name: "Result history" }))
      .getByRole("button", { pressed: false }));
    expect(route.replace).toHaveBeenCalledWith(`${domainPath}/compare?tab=details&older=${otherId}`, { scroll: false });

    route.query = `tab=details&older=${otherId}`;
    rerender(<DomainComparePage />);
    await screen.findByRole("button", { name: "New 0" });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(apiPath + `/compare/${otherId}`);
    expect(postRequests()).toHaveLength(0);
  });

  it("opens an older result from the URL on initial load", async () => {
    route.query = `older=${otherId}`;
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(other.data));

    render(<DomainComparePage />);

    expect(await screen.findByRole("button", { name: "New 0" })).toBeInTheDocument();
    expect(fetchMock.mock.calls[1][0]).toBe(apiPath + `/compare/${otherId}`);
  });

  it("automatically starts matching once across rerenders and reselection", async () => {
    const pending = deferredResponse();
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "POST") return pending.response;
      if (String(url).endsWith("/history")) return Response.json(completed.history);
      return Response.json(String(url).endsWith(otherId) ? other.data : none);
    });
    const { rerender } = render(<DomainComparePage />);

    expect(await screen.findByText("Matching findings…")).toBeInTheDocument();
    rerender(<DomainComparePage />);
    route.query = `older=${otherId}`;
    rerender(<DomainComparePage />);
    await screen.findByRole("button", { name: "New 0" });
    route.query = "";
    rerender(<DomainComparePage />);
    await screen.findByText("Matching findings…");
    expect(postRequests()).toHaveLength(1);
    expect(postRequests()[0][0]).toBe(apiPath + `/compare/${olderId}/match`);

    await act(async () => { pending.resolve(completed.data); });
    expect(await screen.findByRole("heading", { name: "Still there" })).toBeInTheDocument();
    expect(postRequests()).toHaveLength(1);
  });

  it("polls every three seconds after a conflict and stops when both flags clear", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(none))
      .mockResolvedValueOnce(Response.json({ error: "Busy" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...none, match: { ...none.match, inProgress: true } }))
      .mockResolvedValueOnce(Response.json({ ...none, match: { ...none.match, reauditRunning: true } }))
      .mockResolvedValueOnce(Response.json(completed.data));

    const { rerender } = render(<DomainComparePage />);
    await act(async () => {});
    expect(screen.getByText("Matching findings…")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await act(async () => { await vi.advanceTimersByTimeAsync(2_999); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await advancePoll();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    rerender(<DomainComparePage />);
    await advancePoll();
    expect(screen.getByRole("heading", { name: "Still there" })).toBeInTheDocument();

    await advancePoll();
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(postRequests()).toHaveLength(1);
  });

  it("allows one renewed automatic POST after a conflict settles on NONE", async () => {
    vi.useFakeTimers();
    const conflict = () => Response.json({ error: "Busy" }, { status: 409 });
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(none))
      .mockResolvedValueOnce(conflict())
      .mockResolvedValueOnce(Response.json(none))
      .mockResolvedValueOnce(conflict())
      .mockResolvedValueOnce(Response.json(none));

    render(<DomainComparePage />);
    await act(async () => {});
    expect(postRequests()).toHaveLength(1);
    await advancePoll();
    expect(postRequests()).toHaveLength(2);
    await advancePoll();
    await advancePoll();
    expect(postRequests()).toHaveLength(2);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it.each(["FAILED", "PENDING"] as const)("retries a retryable %s match after a click", async (status) => {
    const pending = deferredResponse();
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json({ ...failed, match: { ...failed.match, status } }))
      .mockReturnValueOnce(pending.response);
    render(<DomainComparePage />);

    const retry = await screen.findByRole("button", { name: "Retry matching" });
    expect(screen.getByText(/Matching failed/)).toBeInTheDocument();
    expect(postRequests()).toHaveLength(0);
    fireEvent.click(retry);
    expect(screen.getByText("Matching findings…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry matching" })).not.toBeInTheDocument();
    expect(postRequests()).toHaveLength(1);

    await act(async () => { pending.resolve(completed.data); });
    expect(await screen.findByRole("heading", { name: "Still there" })).toBeInTheDocument();
  });

  it.each([
    ["tooLarge", /Matching supports up to 150 visible findings/],
    ["uncertified", /A result has incomplete or unverified findings/],
  ] as const)("shows the %s explanation without offering matching", async (scenario, explanation) => {
    const blocked = comparisonFixture(olderId, scenario);
    fetchMock
      .mockResolvedValueOnce(Response.json(blocked.history))
      .mockResolvedValueOnce(Response.json(blocked.data));
    render(<DomainComparePage />);

    expect(await screen.findByText(explanation)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry matching" })).not.toBeInTheDocument();
    expect(postRequests()).toHaveLength(0);
  });

  it("shows an empty state with a link back to the domain", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...completed.history, history: [] }));

    render(<DomainComparePage />);

    expect(await screen.findByText("No older results to compare.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to Accessibility" })).toHaveAttribute("href", domainPath);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["history", "comparison", "match"] as const)("reports a %s network error", async (request) => {
    if (request !== "history") fetchMock.mockResolvedValueOnce(Response.json(completed.history));
    if (request === "match") fetchMock.mockResolvedValueOnce(Response.json(none));
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<DomainComparePage />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn.t/i);
  });

  it("names the project and the run the way the domain page does", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(completed.data));
    render(<DomainComparePage />);

    await screen.findByRole("heading", { name: "Still there" });
    const nav = screen.getByRole("navigation", { name: "Current project and audit run" });
    expect(within(nav).getByRole("link", { name: "Shopfront" })).toHaveAttribute("href", "/projects/shopfront");
    expect(within(nav).getByRole("link", { name: "Run #24" })).toHaveAttribute("href", "/projects/shopfront/runs/run-24");
  });

  it("keeps a completed comparison on screen while a re-audit runs in the project", async () => {
    vi.useFakeTimers();
    const busy = { ...completed.data!, match: { ...completed.data!.match, reauditRunning: true } };
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(busy))
      .mockResolvedValueOnce(Response.json(completed.data));
    render(<DomainComparePage />);
    await act(async () => {});

    expect(screen.getByRole("heading", { name: "Still there" })).toBeInTheDocument();
    expect(screen.getByText(/A re-audit is running in this project/)).toBeInTheDocument();
    await advancePoll();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/A re-audit is running in this project/)).not.toBeInTheDocument();
    expect(postRequests()).toHaveLength(0);
  });

  it.each([
    ["a network error", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 503", () => Promise.resolve(Response.json({ error: "Unavailable" }, { status: 503 }))],
    ["a body cut off while it loads", () => Promise.resolve(new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("terminated")); },
    })))],
  ])("keeps the comparison on screen and keeps polling after %s on a poll", async (_label, failure) => {
    vi.useFakeTimers();
    const busy = { ...completed.data!, match: { ...completed.data!.match, reauditRunning: true } };
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(busy))
      .mockImplementationOnce(failure)
      .mockResolvedValueOnce(Response.json(completed.data));
    render(<DomainComparePage />);
    await act(async () => {});
    expect(screen.getByRole("heading", { name: "Still there" })).toBeInTheDocument();

    await advancePoll();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("heading", { name: "Still there" })).toBeInTheDocument();
    expect(screen.getByText("Couldn’t refresh this comparison. Trying again…")).toBeInTheDocument();

    await advancePoll();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(screen.getByRole("heading", { name: "Still there" })).toBeInTheDocument();
    expect(screen.queryByText(/Couldn’t refresh this comparison/)).not.toBeInTheDocument();
    expect(screen.queryByText(/A re-audit is running in this project/)).not.toBeInTheDocument();
    expect(postRequests()).toHaveLength(0);
  });

  it.each([
    ["a 404", () => Response.json({ error: "Not found" }, { status: 404 })],
    ["a 401", () => Response.json({ error: "Unauthorized" }, { status: 401 })],
    ["the sign-in page", () => new Response("<!doctype html><title>Sign in</title>", { headers: { "content-type": "text/html" } })],
  ])("keeps the comparison on screen but stops polling after %s on a poll", async (_label, failure) => {
    vi.useFakeTimers();
    const busy = { ...completed.data!, match: { ...completed.data!.match, reauditRunning: true } };
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(busy))
      .mockImplementationOnce(() => Promise.resolve(failure()));
    render(<DomainComparePage />);
    await act(async () => {});

    await advancePoll();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("heading", { name: "Still there" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t refresh this comparison. Refresh the page to try again.");
    expect(screen.queryByText(/Trying again/)).not.toBeInTheDocument();

    await advancePoll();
    await advancePoll();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("reloads the history instead of matching when a re-audit replaces the live result", async () => {
    const previousLive = completed.history.live;
    const live2 = { ...completed.data!.live, resultId: "live-2" };
    const reloaded = {
      ...completed.history,
      live: { ...previousLive, resultId: "live-2" },
      history: [{ ...previousLive, matchState: "COMPLETED" }, ...completed.history.history],
    };
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json({ ...none, live: live2 }))
      .mockResolvedValueOnce(Response.json(reloaded))
      .mockResolvedValueOnce(Response.json({ ...completed.data, live: live2, older: completed.data!.live }));
    render(<DomainComparePage />);

    expect(await screen.findByRole("heading", { name: "Still there" })).toBeInTheDocument();
    expect(screen.getByText(/This domain was re-audited/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      apiPath + "/history",
      apiPath + `/compare/${olderId}`,
      apiPath + "/history",
      apiPath + `/compare/${previousLive.resultId}`,
    ]);
    expect(postRequests()).toHaveLength(0);
  });

  it("explains a run without a result for the domain instead of asking for a refresh", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Not found" }, { status: 404 }));
    render(<DomainComparePage />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This run has no Accessibility result to compare.");
    expect(alert).not.toHaveTextContent(/refresh/i);
  });

  it("keeps the older results and a retry after the automatic match fails", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(none))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(Response.json(completed.data));
    render(<DomainComparePage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t match findings. Try again.");
    expect(screen.getByRole("complementary", { name: "Result history" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry matching" }));
    expect(await screen.findByRole("heading", { name: "Still there" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(postRequests()).toHaveLength(2);
  });

  it("ignores an older pair's late GET and does not start matching it", async () => {
    const pending = deferredResponse();
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockReturnValueOnce(pending.response)
      .mockResolvedValueOnce(Response.json(other.data));
    const { rerender } = render(<DomainComparePage />);
    await screen.findByText("Loading comparison…");
    route.query = `older=${otherId}`;
    rerender(<DomainComparePage />);
    await screen.findByRole("button", { name: "New 0" });

    await act(async () => { pending.resolve(none); });

    expect(screen.getByRole("button", { name: "New 0" })).toBeInTheDocument();
    expect(postRequests()).toHaveLength(0);
  });

  it("ignores a previous run's late POST and aborts the current GET on unmount", async () => {
    const pendingPost = deferredResponse();
    const pendingGet = deferredResponse();
    fetchMock
      .mockResolvedValueOnce(Response.json(completed.history))
      .mockResolvedValueOnce(Response.json(none))
      .mockReturnValueOnce(pendingPost.response)
      .mockReturnValueOnce(pendingGet.response);
    const { rerender, unmount } = render(<DomainComparePage />);
    await screen.findByText("Matching findings…");

    route.runSlug = "run-25";
    rerender(<DomainComparePage />);
    await act(async () => { pendingPost.resolve(completed.data); });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("/api/runs/internal-run-25/domains/ACCESSIBILITY/history");
    expect(screen.queryByRole("heading", { name: "Still there" })).not.toBeInTheDocument();

    const signal = fetchMock.mock.calls.at(-1)?.[1]?.signal;
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => { pendingGet.resolve(completed.history); });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

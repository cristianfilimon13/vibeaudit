import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import {
  ActiveRunsProvider,
  useActiveRuns,
} from "@/components/active-runs/active-runs-context";

const { refreshMock } = vi.hoisted(() => ({ refreshMock: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

function Consumer() {
  const { runs, isLoading } = useActiveRuns();
  return (
    <div>
      <span data-testid="loading">{String(isLoading)}</span>
      <span data-testid="count">{runs.length}</span>
      <span data-testid="ids">{runs.map((r) => r.id).join(",")}</span>
    </div>
  );
}

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

beforeEach(() => {
  fetchMock.mockReset();
  refreshMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

function jsonOk(body: unknown) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
}

async function flushAllMicrotasks() {
  // Promises resolved within the provider need a microtask flush. Two ticks
  // covers: fetch().then → setState → schedule (setTimeout registered).
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("ActiveRunsProvider", () => {
  it("loads runs on mount and exposes them via useActiveRuns", async () => {
    vi.useFakeTimers();
    fetchMock.mockReturnValue(
      jsonOk({
        runs: [
          {
            id: "r1",
            projectId: "p1",
            projectName: "Proj",
            status: "RUNNING",
            createdAt: "2026-05-27T10:00:00Z",
          },
        ],
      })
    );

    render(
      <ActiveRunsProvider>
        <Consumer />
      </ActiveRunsProvider>
    );

    await act(async () => {
      await flushAllMicrotasks();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("count").textContent).toBe("1");
    expect(screen.getByTestId("ids").textContent).toBe("r1");
    expect(screen.getByTestId("loading").textContent).toBe("false");
  });

  it("polls at 5s when there are active runs", async () => {
    vi.useFakeTimers();
    fetchMock.mockReturnValue(
      jsonOk({
        runs: [
          {
            id: "r1",
            projectId: "p1",
            projectName: "Proj",
            status: "RUNNING",
            createdAt: "2026-05-27T10:00:00Z",
          },
        ],
      })
    );

    render(
      <ActiveRunsProvider>
        <Consumer />
      </ActiveRunsProvider>
    );

    await act(async () => {
      await flushAllMicrotasks();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushAllMicrotasks();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushAllMicrotasks();
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("polls at 30s when runs list is empty", async () => {
    vi.useFakeTimers();
    fetchMock.mockReturnValue(jsonOk({ runs: [] }));

    render(
      <ActiveRunsProvider>
        <Consumer />
      </ActiveRunsProvider>
    );

    await act(async () => {
      await flushAllMicrotasks();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushAllMicrotasks();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(25000);
      await flushAllMicrotasks();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps last-known state on network error", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockReturnValueOnce(
        jsonOk({
          runs: [
            {
              id: "r1",
              projectId: "p1",
              projectName: "Proj",
              status: "RUNNING",
              createdAt: "2026-05-27T10:00:00Z",
            },
          ],
        })
      )
      .mockImplementationOnce(() => Promise.reject(new Error("network down")));
    // G-m5: the ambient poll must swallow transient errors WITHOUT touching the
    // console (forbidden in client code). Spy on warn/error to assert silence.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <ActiveRunsProvider>
        <Consumer />
      </ActiveRunsProvider>
    );

    await act(async () => {
      await flushAllMicrotasks();
    });
    expect(screen.getByTestId("count").textContent).toBe("1");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushAllMicrotasks();
    });
    // Last-known state retained across the failed tick, and no console output.
    expect(screen.getByTestId("count").textContent).toBe("1");
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("refreshes server data when an active run finishes (disappears from the poll)", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockReturnValueOnce(
        jsonOk({
          runs: [
            {
              id: "r1",
              projectId: "p1",
              projectName: "Proj",
              status: "RUNNING",
              createdAt: "2026-05-27T10:00:00Z",
            },
          ],
        })
      )
      .mockReturnValue(jsonOk({ runs: [] }));

    render(
      <ActiveRunsProvider>
        <Consumer />
      </ActiveRunsProvider>
    );

    await act(async () => {
      await flushAllMicrotasks();
    });
    expect(screen.getByTestId("count").textContent).toBe("1");
    expect(refreshMock).not.toHaveBeenCalled();

    // Next poll: the run is gone → it finished → refresh the server shell once.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushAllMicrotasks();
    });
    expect(screen.getByTestId("count").textContent).toBe("0");
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it("does not refresh while the same runs stay active", async () => {
    vi.useFakeTimers();
    fetchMock.mockReturnValue(
      jsonOk({
        runs: [
          {
            id: "r1",
            projectId: "p1",
            projectName: "Proj",
            status: "RUNNING",
            createdAt: "2026-05-27T10:00:00Z",
          },
        ],
      })
    );

    render(
      <ActiveRunsProvider>
        <Consumer />
      </ActiveRunsProvider>
    );

    await act(async () => {
      await flushAllMicrotasks();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flushAllMicrotasks();
    });

    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("throws when useActiveRuns is used outside provider", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Consumer />)).toThrow(
      /useActiveRuns must be used within ActiveRunsProvider/
    );
    errSpy.mockRestore();
  });
});

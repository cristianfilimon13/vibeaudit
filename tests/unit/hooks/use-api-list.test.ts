import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useApiList } from "@/hooks/use-api-list";

interface Item {
  id: string;
  name: string;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function listResponse(items: Item[], status = 200): Response {
  return new Response(
    JSON.stringify({
      data: items,
      pagination: { page: 1, limit: 20, total: items.length, totalPages: 1 },
    }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

function searchOf(input: unknown): string | null {
  return new URL(String(input)).searchParams.get("search");
}

const ALPHA: Item[] = [{ id: "a", name: "Alpha" }];
const BETA: Item[] = [{ id: "b", name: "Beta" }];

type Props = { params: Record<string, string> };

describe("useApiList", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the newest search when an older response lands last", async () => {
    const alpha = deferred<Response>();
    const beta = deferred<Response>();
    fetchMock.mockImplementation((input: unknown) =>
      searchOf(input) === "alpha" ? alpha.promise : beta.promise
    );

    const { result, rerender } = renderHook(
      ({ params }: Props) => useApiList<Item>("/api/projects", { params }),
      { initialProps: { params: { search: "alpha" } } }
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    rerender({ params: { search: "beta" } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      beta.resolve(listResponse(BETA));
    });
    await waitFor(() => expect(result.current.data).toEqual(BETA));

    await act(async () => {
      alpha.resolve(listResponse(ALPHA));
    });

    expect(result.current.data).toEqual(BETA);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("aborts the in-flight request on unmount", async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));

    const params = { search: "alpha" };
    const { unmount } = renderHook(() =>
      useApiList<Item>("/api/projects", { params })
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const init = fetchMock.mock.calls[0][1] as RequestInit | undefined;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal?.aborted).toBe(false);

    unmount();

    expect(init?.signal?.aborted).toBe(true);
  });

  it("aborts the previous request when the params change, without an error", async () => {
    const beta = deferred<Response>();
    fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (searchOf(input) === "beta") return beta.promise;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted.", "AbortError"))
        );
      });
    });

    const { result, rerender } = renderHook(
      ({ params }: Props) => useApiList<Item>("/api/projects", { params }),
      { initialProps: { params: { search: "alpha" } } }
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const alphaSignal = (fetchMock.mock.calls[0][1] as RequestInit | undefined)?.signal;

    rerender({ params: { search: "beta" } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    expect(alphaSignal?.aborted).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(true);

    await act(async () => {
      beta.resolve(listResponse(BETA));
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual(BETA);
    expect(result.current.error).toBeNull();
  });

  it("reports loading from the params change on, while the debounced request waits", async () => {
    fetchMock.mockImplementation((input: unknown) =>
      Promise.resolve(listResponse(searchOf(input) === "beta" ? BETA : ALPHA))
    );

    const { result, rerender } = renderHook(
      ({ params }: Props) =>
        useApiList<Item>("/api/projects", { params, debounceMs: 300 }),
      { initialProps: { params: { search: "alpha" } } }
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual(ALPHA);

    rerender({ params: { search: "beta" } });

    // The data still belongs to "alpha", and the "beta" request has not started.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(true);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual(BETA);
  });

  it("writes the error of the current request", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response("boom", { status: 500 }))
    );

    const params = { search: "beta" };
    const { result } = renderHook(() =>
      useApiList<Item>("/api/projects", { params })
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("Failed to fetch: 500");
  });

  it("refresh supersedes the request in flight", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    fetchMock
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const { result } = renderHook(() => useApiList<Item>("/api/projects"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const firstSignal = (fetchMock.mock.calls[0][1] as RequestInit | undefined)?.signal;

    act(() => {
      void result.current.refresh();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(firstSignal?.aborted).toBe(true);

    await act(async () => {
      second.resolve(listResponse(BETA));
    });
    await act(async () => {
      first.resolve(new Response("boom", { status: 500 }));
    });

    expect(result.current.data).toEqual(BETA);
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
  });
});

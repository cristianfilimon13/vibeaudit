import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockToastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({
  toast: { error: (...a: unknown[]) => mockToastError(...a) },
}));

import { useDomainAuditPhase } from "@/hooks/use-domain-audit-phase";

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const base = {
  projectId: "p1",
  domain: "SECURITY",
  runStatus: "COMPLETED" as string | null,
  hasResult: false,
  onComplete: () => {},
  pollMs: 1000,
};

beforeEach(() => {
  vi.useFakeTimers();
  mockToastError.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useDomainAuditPhase — polling error surfacing", () => {
  it("toasts and sets error state when the poll fetch throws (network blip)", async () => {
    global.fetch = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useDomainAuditPhase(base));
    await advance(0);

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeTruthy();
    expect(result.current.phase).toBe("failed");
  });

  it("toasts and sets error state on a non-200 response", async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    })) as unknown as typeof fetch;

    const { result } = renderHook(() => useDomainAuditPhase(base));
    await advance(0);

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeTruthy();
    expect(result.current.phase).toBe("failed");
  });

  it("retry() clears the error and restarts polling", async () => {
    let shouldFail = true;
    global.fetch = vi.fn(async () => {
      if (shouldFail) throw new Error("network down");
      return { ok: true, json: async () => ({ status: "idle" }) } as unknown as Response;
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useDomainAuditPhase(base));
    await advance(0);
    expect(result.current.error).toBeTruthy();

    shouldFail = false;
    await act(async () => {
      result.current.retry();
    });
    await advance(0);

    expect(result.current.error).toBeNull();
  });
});

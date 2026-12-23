import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTimeout } from "@/lib/with-timeout";

describe("withTimeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes the result through and clears its timer", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 1_000)).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes the rejection through and clears its timer", async () => {
    const error = new Error("redis down");
    await expect(withTimeout(Promise.reject(error), 1_000)).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects when the promise does not settle in time", async () => {
    const timedOut = expect(withTimeout(new Promise(() => {}), 1_000)).rejects.toThrow(
      "timed out after 1000 ms"
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await timedOut;
  });
});

import { describe, expect, it, vi } from "vitest";
import { raceAbort } from "@/lib/race-abort";

const never = () => new Promise<never>(() => {});

describe("raceAbort", () => {
  it("passes the result and the rejection through", async () => {
    const { signal } = new AbortController();
    const error = new Error("redis down");

    await expect(raceAbort(Promise.resolve("ok"), signal)).resolves.toBe("ok");
    await expect(raceAbort(Promise.reject(error), signal)).rejects.toBe(error);
  });

  it("rejects with the reason when the signal aborts first", async () => {
    const controller = new AbortController();
    const reason = new Error("lock lost");

    const raced = expect(raceAbort(never(), controller.signal)).rejects.toBe(reason);
    controller.abort(reason);
    await raced;
  });

  it("rejects when the signal is already aborted, also next to a settled promise", async () => {
    const reason = new Error("lock lost");

    await expect(raceAbort(Promise.resolve("ok"), AbortSignal.abort(reason))).rejects.toBe(reason);
  });

  it("removes its listener when the promise settles", async () => {
    const { signal } = new AbortController();
    const added = vi.spyOn(signal, "addEventListener");
    const removed = vi.spyOn(signal, "removeEventListener");

    await raceAbort(Promise.resolve("ok"), signal);

    expect(added).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledExactlyOnceWith("abort", added.mock.calls[0][1]);
  });
});

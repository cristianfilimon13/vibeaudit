import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { log } from "@/lib/logger";
import { installWorkerShutdown, shutdownWorkers } from "@/lib/queue/worker-shutdown";

/**
 * SIGINT / SIGTERM on the worker process. A plain close() waits for the active
 * jobs, and a CLI audit job can run for an hour: the exit hook that kills the
 * live CLI process groups would only run after it. So every worker closes with
 * force, and one failure does not hold the others open.
 */
describe("shutdownWorkers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("closes every worker with force, without waiting for active jobs", async () => {
    const workers = [0, 1, 2].map(() => ({
      close: vi.fn(async () => {}),
    }));

    await shutdownWorkers(workers);

    for (const worker of workers) {
      expect(worker.close).toHaveBeenCalledTimes(1);
      expect(worker.close).toHaveBeenCalledWith(true);
    }
    expect(log.error).not.toHaveBeenCalled();
  });

  it("closes the other workers when one rejects, and logs the rejection", async () => {
    let slowClosed = false;
    const failing = {
      close: vi.fn(async () => {
        throw new Error("redis connection lost");
      }),
    };
    const slow = {
      close: vi.fn(
        () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              slowClosed = true;
              resolve();
            }, 10)
          )
      ),
    };
    const healthy = { close: vi.fn(async () => {}) };

    await expect(shutdownWorkers([failing, slow, healthy])).resolves.toBeUndefined();

    expect(slow.close).toHaveBeenCalledWith(true);
    expect(healthy.close).toHaveBeenCalledWith(true);
    // It waits for every close to settle, not only for the first failure.
    expect(slowClosed).toBe(true);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error: "redis connection lost" })
    );
  });

  it("treats a close that throws synchronously as a rejection", async () => {
    const throwing = {
      close: vi.fn((): Promise<void> => {
        throw new Error("already closed");
      }),
    };
    const healthy = { close: vi.fn(async () => {}) };

    await expect(shutdownWorkers([throwing, healthy])).resolves.toBeUndefined();

    expect(healthy.close).toHaveBeenCalledWith(true);
    expect(log.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error: "already closed" })
    );
  });
});

/**
 * A closed terminal sends SIGHUP. Node's default action for it ends the process
 * without the `exit` listeners, so the hook that kills the live CLI groups
 * would not run: the worker handles SIGHUP like SIGINT and SIGTERM.
 */
describe("installWorkerShutdown", () => {
  type Listener = () => Promise<void>;
  const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
  // The listeners stay out of the test runner's own process.
  const listeners = new Map<string | symbol, Listener>();

  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    const realOn = process.on.bind(process);
    vi.spyOn(process, "on").mockImplementation(((event: string | symbol, listener: Listener) => {
      if (!STOP_SIGNALS.includes(String(event))) return realOn(event, listener);
      listeners.set(event, listener);
      return process;
    }) as typeof process.on);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(STOP_SIGNALS)("on %s, closes every worker with force, then exits 0", async (signal) => {
    const workers = [0, 1].map(() => ({ close: vi.fn(async () => {}) }));
    const exit = vi.fn();
    installWorkerShutdown(workers, exit);

    const listener = listeners.get(signal);
    expect(listener).toBeDefined();
    await listener?.();

    for (const worker of workers) expect(worker.close).toHaveBeenCalledWith(true);
    expect(exit).toHaveBeenCalledWith(0);
    expect(exit.mock.invocationCallOrder[0]).toBeGreaterThan(
      workers[1].close.mock.invocationCallOrder[0]
    );
  });
});

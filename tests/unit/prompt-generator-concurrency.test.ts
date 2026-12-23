import { describe, expect, it } from "vitest";
import { runBoundedPool } from "@/lib/audit/bounded-pool";
import { resolvePromptGenConcurrency } from "@/lib/audit/engine-helpers";

// Prompt generation runs the ~16 LLM calls with bounded concurrency
// for API/SDK engines, but stays strictly serial for CLI engines (shared subscription
// session). These tests cover the two extracted, side-effect-free primitives:
// `resolvePromptGenConcurrency` (the engine→concurrency decision) and `runBoundedPool`
// (the pool itself). The full generateProjectPrompts wiring is exercised by the
// integration tier, which can mock sendPrompt/buildContext.

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("resolvePromptGenConcurrency", () => {
  it("forces serial (1) for CLI engines regardless of the env bound", () => {
    expect(resolvePromptGenConcurrency("claude_cli", 8)).toBe(1);
    expect(resolvePromptGenConcurrency("codex_cli", 8)).toBe(1);
  });

  it("uses the env bound for API/SDK engines", () => {
    expect(resolvePromptGenConcurrency("claude_api", 3)).toBe(3);
    expect(resolvePromptGenConcurrency("claude_sdk", 3)).toBe(3);
  });

  it("clamps to at least 1 and treats null/undefined engine as parallelizable", () => {
    expect(resolvePromptGenConcurrency("claude_api", 0)).toBe(1);
    expect(resolvePromptGenConcurrency(null, 4)).toBe(4);
    expect(resolvePromptGenConcurrency(undefined, 4)).toBe(4);
  });
});

describe("runBoundedPool", () => {
  it("drains live checkouts and stops assigning prompts after a cap check throws", async () => {
    let finish!: () => void;
    const checkout = new Promise<void>((resolve) => { finish = resolve; });
    const failure = new Error("cap read failed");
    const started: number[] = [];
    let released = false;
    const pool = runBoundedPool([0, 1, 2, 3], 3, async (item) => {
      started.push(item);
      if (item === 1) throw failure;
      await checkout;
    }).finally(() => { released = true; });
    const rejected = expect(pool).rejects.toBe(failure);
    await tick();
    const early = released;
    finish();
    await rejected;
    expect(early).toBe(false);
    expect(started).toEqual([0, 1, 2]);
  });

  it("processes all items while never exceeding the concurrency limit", async () => {
    const items = Array.from({ length: 16 }, (_, i) => i);
    const processed: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    await runBoundedPool(items, 3, async (item) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await tick();
      processed.push(item);
      inFlight--;
    });

    expect(processed.sort((a, b) => a - b)).toEqual(items);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    // 16 items at concurrency 3 should genuinely overlap, not run one-at-a-time.
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("runs strictly one-at-a-time at concurrency 1 (CLI semantics)", async () => {
    const items = Array.from({ length: 5 }, (_, i) => i);
    let inFlight = 0;
    let maxInFlight = 0;

    await runBoundedPool(items, 1, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await tick();
      inFlight--;
    });

    expect(maxInFlight).toBe(1);
  });

  it("short-circuits pending items once an abort flag is set (cap-exceeded mid-pool)", async () => {
    const items = Array.from({ length: 16 }, (_, i) => i);
    const reallyProcessed: number[] = [];
    let aborted = false;

    await runBoundedPool(items, 3, async (item) => {
      // Mirrors processPrompt: re-check the abort flag at the top, no-op if set.
      if (aborted) return;
      await tick();
      // Trip the abort partway through the batch.
      if (item === 4) {
        aborted = true;
        return;
      }
      reallyProcessed.push(item);
    });

    // Once aborted, later items no-op — far fewer than all 16 do real work.
    expect(reallyProcessed.length).toBeLessThan(16);
    expect(reallyProcessed).not.toContain(15);
  });
});

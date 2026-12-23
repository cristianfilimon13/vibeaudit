import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn(),
}));

import { getMatchCacheKey } from "@/lib/audit/lineage/match-cache";

describe("getMatchCacheKey", () => {
  it("is stable for the same inputs and namespaced", () => {
    const a = getMatchCacheKey({ freshKey: "abc", previousRunId: "run-1" });
    const b = getMatchCacheKey({ freshKey: "abc", previousRunId: "run-1" });
    expect(a).toBe(b);
    expect(a).toMatch(/^audit:reconcile:match:[a-f0-9]{64}$/);
  });

  it("never reuses a decision from the unfenced v1 prompt", () => {
    const key = getMatchCacheKey({ freshKey: "a", previousRunId: "run-1" });
    const v1 = createHash("sha256").update("a:run-1:v1").digest("hex");
    expect(key).not.toBe(`audit:reconcile:match:${v1}`);
  });

  it("varies by freshKey", () => {
    expect(getMatchCacheKey({ freshKey: "a", previousRunId: "run-1" })).not.toBe(
      getMatchCacheKey({ freshKey: "b", previousRunId: "run-1" })
    );
  });

  it("varies by previousRunId (so a key cached against one run is not reused for another)", () => {
    expect(getMatchCacheKey({ freshKey: "a", previousRunId: "run-1" })).not.toBe(
      getMatchCacheKey({ freshKey: "a", previousRunId: "run-2" })
    );
  });
});

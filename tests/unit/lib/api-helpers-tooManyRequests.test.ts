import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { tooManyRequests } from "@/lib/api/helpers";

describe("tooManyRequests", () => {
  it("returns a 429 response", () => {
    const res = tooManyRequests(30);
    expect(res.status).toBe(429);
  });

  it("sets Retry-After header (rounded up to integer seconds)", () => {
    const res = tooManyRequests(12.3);
    expect(res.headers.get("Retry-After")).toBe("13");
  });

  it("clamps negative retry-after to 0", () => {
    const res = tooManyRequests(-5);
    expect(res.headers.get("Retry-After")).toBe("0");
  });

  it("preserves whole-second values exactly", () => {
    const res = tooManyRequests(60);
    expect(res.headers.get("Retry-After")).toBe("60");
  });

  it("returns the standard error JSON shape with retryAfterMs", async () => {
    const res = tooManyRequests(10);
    const body = await res.json();
    expect(body).toEqual({ error: "Too many requests", retryAfterMs: 10_000 });
  });
});

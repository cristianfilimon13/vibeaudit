import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSet = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ set: mockSet }),
}));

import { claimEmailThrottle } from "@/lib/notifications/throttle";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("claimEmailThrottle", () => {
  it("claims throttle window with a 300 second default TTL", async () => {
    mockSet.mockResolvedValue("OK");

    await expect(claimEmailThrottle("user-1")).resolves.toBe(true);
    expect(mockSet).toHaveBeenCalledWith(
      "notif:email:throttle:user-1",
      "1",
      "EX",
      300,
      "NX"
    );
  });

  it("returns false when the throttle key already exists", async () => {
    mockSet.mockResolvedValue(null);

    await expect(claimEmailThrottle("user-1")).resolves.toBe(false);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

// next/navigation's redirect() throws to stop rendering; the mock does the same,
// so the test also proves nothing after the call renders.
const redirectMock = vi.hoisted(() =>
  vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  })
);
vi.mock("next/navigation", () => ({
  redirect: redirectMock,
}));

import RootPage from "@/app/page";

beforeEach(() => {
  redirectMock.mockClear();
});

describe("RootPage (/)", () => {
  it("redirects to /dashboard", () => {
    expect(() => RootPage()).toThrow("NEXT_REDIRECT /dashboard");
    expect(redirectMock).toHaveBeenCalledTimes(1);
    expect(redirectMock).toHaveBeenCalledWith("/dashboard");
  });
});

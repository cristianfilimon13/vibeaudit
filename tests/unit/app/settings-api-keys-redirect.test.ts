import { beforeEach, describe, expect, it, vi } from "vitest";

// next/navigation's permanentRedirect() throws to stop rendering; the mock does
// the same, so the test also proves nothing after the call renders.
const permanentRedirectMock = vi.hoisted(() =>
  vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  })
);
vi.mock("next/navigation", () => ({
  permanentRedirect: permanentRedirectMock,
}));

import ApiKeysPage from "@/app/settings/api-keys/page";

beforeEach(() => {
  permanentRedirectMock.mockClear();
});

describe("ApiKeysPage (/settings/api-keys)", () => {
  it("redirects permanently to the Integrations tab", async () => {
    await expect(async () => ApiKeysPage()).rejects.toThrow(
      "NEXT_REDIRECT /settings#integrations"
    );
    expect(permanentRedirectMock).toHaveBeenCalledTimes(1);
    expect(permanentRedirectMock).toHaveBeenCalledWith("/settings#integrations");
  });
});

import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockCookieGet = vi.hoisted(() => vi.fn());

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: mockCookieGet })),
}));

import { LastUsedBadge } from "@/components/auth/last-used-badge";
import { LAST_SIGNIN_PROVIDER_COOKIE } from "@/lib/auth/last-signin-cookie";

async function renderBadgeStrip() {
  const github = await LastUsedBadge({ provider: "github" });
  const credentials = await LastUsedBadge({ provider: "credentials" });
  return render(
    <div>
      {github}
      {credentials}
    </div>
  );
}

function setLastProvider(provider: string | null) {
  mockCookieGet.mockImplementation((name: string) =>
    name === LAST_SIGNIN_PROVIDER_COOKIE && provider ? { value: provider } : undefined
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  setLastProvider(null);
});

describe("LastUsedBadge", () => {
  it("renders no badge when the cookie is absent", async () => {
    const { asFragment } = await renderBadgeStrip();

    expect(asFragment()).toMatchInlineSnapshot(`
      <DocumentFragment>
        <div />
      </DocumentFragment>
    `);
  });

  it("renders the GitHub badge from the cookie", async () => {
    setLastProvider("github");

    const { asFragment } = await renderBadgeStrip();

    expect(asFragment()).toMatchInlineSnapshot(`
      <DocumentFragment>
        <div>
          <span
            class="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium leading-none text-emerald-700"
            data-provider="github"
          >
            Last used
          </span>
        </div>
      </DocumentFragment>
    `);
  });

  it("renders the credentials badge from the cookie", async () => {
    setLastProvider("credentials");

    const { asFragment } = await renderBadgeStrip();

    expect(asFragment()).toMatchInlineSnapshot(`
      <DocumentFragment>
        <div>
          <span
            class="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium leading-none text-emerald-700"
            data-provider="credentials"
          >
            Last used
          </span>
        </div>
      </DocumentFragment>
    `);
  });
});

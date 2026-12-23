import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The page GitHub redirects to after it creates the App. The state check and
// the super-admin check must both run before any call to GitHub.
const authMock = vi.hoisted(() => vi.fn());
// The request's cookies, by name.
const cookieJar = vi.hoisted(() => ({ current: {} as Record<string, string> }));
const mockCreateFromManifest = vi.hoisted(() => vi.fn());

const HTTPS_STATE_COOKIE = "__Host-vibeaudit.github-app-state";
const HTTP_STATE_COOKIE = "vibeaudit.github-app-state";

vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.current[name];
      return value === undefined ? undefined : { name, value };
    },
  }),
}));
vi.mock("@octokit/rest", () => ({
  Octokit: class {
    rest = { apps: { createFromManifest: mockCreateFromManifest } };
  },
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/components/settings/github-app-result", () => ({
  GithubAppResult: () => null,
}));

import GithubAppResultPage from "@/app/(dashboard)/settings/github-app/page";
import type { GithubAppResultOutcome } from "@/components/settings/github-app-result";

async function outcomeFor(search: Record<string, string | string[]>) {
  const element = await GithubAppResultPage({
    searchParams: Promise.resolve(search),
  });
  return (element.props as { outcome: GithubAppResultOutcome }).outcome;
}

const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...originalEnv };
  process.env.AUTH_URL = "https://audit.example.com";
  cookieJar.current = { [HTTPS_STATE_COOKIE]: "state-1" };
  authMock.mockResolvedValue({ user: { id: "admin-1", isSuperAdmin: true } });
  mockCreateFromManifest.mockResolvedValue({
    data: {
      id: 7,
      slug: "vibeaudit-abc123",
      name: "VibeAudit abc123",
      html_url: "https://github.com/apps/vibeaudit-abc123",
      client_id: "Iv23li",
      client_secret: "client-secret",
      webhook_secret: "whsec",
      pem: "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n",
    },
  });
});

afterEach(() => {
  process.env = originalEnv;
});

describe("/settings/github-app", () => {
  it("sends a visitor without a session to sign-in", async () => {
    authMock.mockResolvedValue(null);
    await expect(
      GithubAppResultPage({ searchParams: Promise.resolve({}) })
    ).rejects.toThrow("NEXT_REDIRECT");
  });

  it("refuses a user who is not the super-admin without calling GitHub", async () => {
    authMock.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: false } });
    expect(await outcomeFor({ code: "c1", state: "state-1" })).toEqual({
      ok: false,
      reason: "FORBIDDEN",
    });
    expect(mockCreateFromManifest).not.toHaveBeenCalled();
  });

  it("refuses a state that does not match the cookie", async () => {
    expect(await outcomeFor({ code: "c1", state: "other" })).toEqual({
      ok: false,
      reason: "STATE_MISMATCH",
    });
    expect(mockCreateFromManifest).not.toHaveBeenCalled();
  });

  it("refuses when the state cookie is gone", async () => {
    cookieJar.current = {};
    expect(await outcomeFor({ code: "c1", state: "state-1" })).toEqual({
      ok: false,
      reason: "STATE_MISMATCH",
    });
    expect(mockCreateFromManifest).not.toHaveBeenCalled();
  });

  it("ignores repeated query params instead of picking one", async () => {
    expect(await outcomeFor({ code: ["c1", "c2"], state: "state-1" })).toEqual({
      ok: false,
      reason: "INVALID_CODE",
    });
    expect(mockCreateFromManifest).not.toHaveBeenCalled();
  });

  it("converts the code and passes the env block to the result view", async () => {
    const outcome = await outcomeFor({ code: "c1", state: "state-1" });
    expect(mockCreateFromManifest).toHaveBeenCalledWith({ code: "c1" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.envBlock).toContain('GITHUB_APP_SLUG="vibeaudit-abc123"');
  });

  it("ignores a state cookie without the __Host- prefix on an https instance", async () => {
    // Another host on the same domain can plant the unprefixed name.
    cookieJar.current = { [HTTP_STATE_COOKIE]: "state-1" };
    expect(await outcomeFor({ code: "c1", state: "state-1" })).toEqual({
      ok: false,
      reason: "STATE_MISMATCH",
    });
    expect(mockCreateFromManifest).not.toHaveBeenCalled();
  });

  it("reads the unprefixed state cookie on an http instance", async () => {
    process.env.AUTH_URL = "http://localhost:3135";
    cookieJar.current = { [HTTP_STATE_COOKIE]: "state-1" };
    const outcome = await outcomeFor({ code: "c1", state: "state-1" });
    expect(mockCreateFromManifest).toHaveBeenCalledWith({ code: "c1" });
    expect(outcome.ok).toBe(true);
  });
});

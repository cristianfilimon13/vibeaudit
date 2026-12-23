import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The seam between the two halves of the GitHub App manifest flow: the start
// route pins the anti-CSRF state in a cookie, and the result page GitHub
// redirects to reads that cookie back. Each side has its own test against
// hard-coded names; this one hands the cookie the route actually sets to the
// page, for every way an instance can configure its URL. A mismatch means every
// manifest flow ends on "state mismatch" and no App can be created.

const authMock = vi.hoisted(() => vi.fn());
// The browser's cookie store for the instance, by name.
const cookieJar = vi.hoisted(() => ({ current: {} as Record<string, string> }));
const mockCreateFromManifest = vi.hoisted(() => vi.fn());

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
import { POST } from "@/app/api/integrations/github/manifest/route";
import type { GithubAppResultOutcome } from "@/components/settings/github-app-result";
import { GITHUB_APP_ENV_KEYS } from "@/lib/env";

const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...originalEnv };
  for (const key of GITHUB_APP_ENV_KEYS) delete process.env[key];
  delete process.env.AUTH_URL;
  delete process.env.NEXT_PUBLIC_APP_URL;
  cookieJar.current = {};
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

/**
 * Starts the flow the way the Settings card does and stores the cookie the
 * route sets, as the browser would. Returns the state GitHub sends back: the
 * one in the form action.
 */
async function startFlow(): Promise<{ cookieName: string; state: string }> {
  const res = await POST(
    new NextRequest("http://localhost/api/integrations/github/manifest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    })
  );
  expect(res.status).toBe(200);

  const pair = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const separator = pair.indexOf("=");
  expect(separator).toBeGreaterThan(0);
  const cookieName = pair.slice(0, separator);
  cookieJar.current[cookieName] = pair.slice(separator + 1);

  const body = (await res.json()) as { action: string };
  const state = new URL(body.action).searchParams.get("state");
  expect(state).toBeTruthy();
  return { cookieName, state: state! };
}

/** GitHub's redirect back to the result page, with the one-time code. */
async function returnFromGithub(state: string): Promise<GithubAppResultOutcome> {
  const element = await GithubAppResultPage({
    searchParams: Promise.resolve({ code: "c1", state }),
  });
  return (element.props as { outcome: GithubAppResultOutcome }).outcome;
}

describe("manifest state seam: start route → result page", () => {
  it.each([
    ["AUTH_URL on https", { AUTH_URL: "https://audit.example.com" }, "__Host-"],
    ["AUTH_URL with the scheme in capitals", { AUTH_URL: "HTTPS://audit.example.com" }, "__Host-"],
    ["NEXT_PUBLIC_APP_URL on https", { NEXT_PUBLIC_APP_URL: "https://audit.example.com" }, "__Host-"],
    ["AUTH_URL on http", { AUTH_URL: "http://localhost:3135" }, ""],
  ])("the page accepts the state cookie the route set (%s)", async (_label, env, prefix) => {
    Object.assign(process.env, env);

    const { cookieName, state } = await startFlow();
    const outcome = await returnFromGithub(state);

    expect(cookieName).toBe(`${prefix}vibeaudit.github-app-state`);
    expect(outcome.ok).toBe(true);
    expect(mockCreateFromManifest).toHaveBeenCalledWith({ code: "c1" });
  });

  it("completes only the latest flow when the admin starts it twice", async () => {
    // Two tabs: the second start replaces the one state cookie, so GitHub's
    // redirect for the first flow no longer matches.
    process.env.AUTH_URL = "https://audit.example.com";

    const first = await startFlow();
    const second = await startFlow();
    expect(second.cookieName).toBe(first.cookieName);
    expect(Object.keys(cookieJar.current)).toEqual([first.cookieName]);

    expect(await returnFromGithub(first.state)).toEqual({
      ok: false,
      reason: "STATE_MISMATCH",
    });
    expect(mockCreateFromManifest).not.toHaveBeenCalled();

    expect((await returnFromGithub(second.state)).ok).toBe(true);
    expect(mockCreateFromManifest).toHaveBeenCalledTimes(1);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockCreateFromManifest = vi.hoisted(() => vi.fn());
vi.mock("@octokit/rest", () => ({
  Octokit: class {
    rest = { apps: { createFromManifest: mockCreateFromManifest } };
  },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  GITHUB_APP_ENV_KEYS,
  getGithubAppPrivateKey,
  isGithubAppEnabled,
} from "@/lib/env";
import {
  buildGithubAppManifest,
  buildManifestActionUrl,
  completeManifestFlow,
  convertManifestCode,
  createManifestState,
  getInstanceUrl,
  manifestStateMatches,
} from "@/lib/github/app-manifest";
import { log } from "@/lib/logger";

const PEM =
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----\n";

function conversion(overrides: Record<string, unknown> = {}) {
  return {
    id: 4242,
    slug: "vibeaudit-3fa9c2",
    name: "VibeAudit 3fa9c2",
    html_url: "https://github.com/apps/vibeaudit-3fa9c2",
    client_id: "Iv23liTestClientId",
    client_secret: "0123456789abcdef0123456789abcdef01234567",
    webhook_secret: "whsec-test-value",
    pem: PEM,
    owner: { login: "octocat" },
    ...overrides,
  };
}

function httpError(status: number) {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

function parseEnvBlock(block: string): Record<string, string> {
  return Object.fromEntries(
    block.split("\n").map((line) => {
      const match = /^([A-Z0-9_]+)="(.*)"$/.exec(line);
      if (!match) throw new Error(`Not an env line: ${line}`);
      return [match[1]!, match[2]!];
    })
  );
}

const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...originalEnv };
  for (const key of GITHUB_APP_ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  process.env = originalEnv;
});

describe("buildGithubAppManifest", () => {
  it("points every URL at the instance and asks only for read access", () => {
    const manifest = buildGithubAppManifest("https://audit.example.com", "abc123");

    expect(manifest).toEqual({
      name: "VibeAudit abc123",
      url: "https://audit.example.com",
      description: expect.stringContaining("https://audit.example.com"),
      hook_attributes: {
        url: "https://audit.example.com/api/webhooks/github",
        active: true,
      },
      redirect_url: "https://audit.example.com/settings/github-app",
      callback_urls: ["https://audit.example.com/api/auth/callback/github"],
      setup_url: "https://audit.example.com/api/integrations/github/callback",
      setup_on_update: true,
      request_oauth_on_install: false,
      public: false,
      default_permissions: {
        contents: "read",
        metadata: "read",
        email_addresses: "read",
      },
      default_events: [],
    });
  });

  it("keeps the generated name within GitHub's 34-character limit", () => {
    expect(buildGithubAppManifest("http://localhost:3135").name.length).toBeLessThanOrEqual(34);
    expect(
      buildGithubAppManifest("http://localhost:3135", "x".repeat(60)).name
    ).toHaveLength(34);
  });
});

describe("getInstanceUrl", () => {
  it("prefers AUTH_URL and drops a trailing slash", () => {
    process.env.AUTH_URL = "https://audit.example.com/";
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3135";
    expect(getInstanceUrl()).toBe("https://audit.example.com");
  });

  it("falls back to NEXT_PUBLIC_APP_URL", () => {
    delete process.env.AUTH_URL;
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3135";
    expect(getInstanceUrl()).toBe("http://localhost:3135");
  });
});

describe("buildManifestActionUrl", () => {
  it("targets the personal account without an org", () => {
    expect(buildManifestActionUrl("s1")).toBe(
      "https://github.com/settings/apps/new?state=s1"
    );
  });

  it("targets the organization when one is given", () => {
    expect(buildManifestActionUrl("s1", "acme-inc")).toBe(
      "https://github.com/organizations/acme-inc/settings/apps/new?state=s1"
    );
  });
});

describe("manifest state", () => {
  it("creates an unguessable hex state", () => {
    const a = createManifestState();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(createManifestState()).not.toBe(a);
  });

  it("matches only an identical, present value", () => {
    expect(manifestStateMatches("abc", "abc")).toBe(true);
    expect(manifestStateMatches("abc", "abd")).toBe(false);
    expect(manifestStateMatches("abc", "abcd")).toBe(false);
    expect(manifestStateMatches(undefined, "abc")).toBe(false);
    expect(manifestStateMatches("abc", undefined)).toBe(false);
    expect(manifestStateMatches("", "")).toBe(false);
  });
});

describe("convertManifestCode", () => {
  it("returns an env block that passes the env.ts GitHub App validation", async () => {
    mockCreateFromManifest.mockResolvedValue({ data: conversion() });

    const outcome = await convertManifestCode("code-1");

    expect(mockCreateFromManifest).toHaveBeenCalledWith({ code: "code-1" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.app).toEqual({
      name: "VibeAudit 3fa9c2",
      slug: "vibeaudit-3fa9c2",
      htmlUrl: "https://github.com/apps/vibeaudit-3fa9c2",
    });

    const values = parseEnvBlock(outcome.envBlock);
    expect(Object.keys(values)).toEqual([...GITHUB_APP_ENV_KEYS]);
    expect(values).toMatchObject({
      GITHUB_APP_ID: "4242",
      GITHUB_APP_CLIENT_ID: "Iv23liTestClientId",
      GITHUB_APP_CLIENT_SECRET: "0123456789abcdef0123456789abcdef01234567",
      GITHUB_APP_WEBHOOK_SECRET: "whsec-test-value",
      GITHUB_APP_SLUG: "vibeaudit-3fa9c2",
    });

    Object.assign(process.env, values);
    expect(isGithubAppEnabled()).toBe(true);
    expect(getGithubAppPrivateKey()).toBe(PEM);
  });

  it("logs the App id and slug, never a secret", async () => {
    mockCreateFromManifest.mockResolvedValue({ data: conversion() });

    await convertManifestCode("code-1");

    const logged = JSON.stringify(vi.mocked(log.info).mock.calls);
    expect(logged).toContain("4242");
    expect(logged).not.toContain("whsec-test-value");
    expect(logged).not.toContain("0123456789abcdef");
    expect(logged).not.toContain("PRIVATE KEY");
  });

  it.each([404, 422])("reports a used or expired code on GitHub %i", async (status) => {
    mockCreateFromManifest.mockRejectedValue(httpError(status));
    expect(await convertManifestCode("code-1")).toEqual({
      ok: false,
      reason: "CODE_REJECTED",
    });
  });

  it("reports GitHub as unavailable on other failures", async () => {
    mockCreateFromManifest.mockRejectedValue(httpError(502));
    expect(await convertManifestCode("code-1")).toEqual({
      ok: false,
      reason: "GITHUB_UNAVAILABLE",
    });

    mockCreateFromManifest.mockRejectedValue(new Error("socket hang up"));
    expect(await convertManifestCode("code-1")).toEqual({
      ok: false,
      reason: "GITHUB_UNAVAILABLE",
    });
  });

  it("refuses a response without a webhook secret instead of a partial block", async () => {
    mockCreateFromManifest.mockResolvedValue({
      data: conversion({ webhook_secret: null }),
    });
    expect(await convertManifestCode("code-1")).toEqual({
      ok: false,
      reason: "MISSING_WEBHOOK_SECRET",
    });
  });

  it("refuses a response it cannot read", async () => {
    mockCreateFromManifest.mockResolvedValue({ data: conversion({ pem: undefined }) });
    expect(await convertManifestCode("code-1")).toEqual({
      ok: false,
      reason: "INVALID_RESPONSE",
    });
  });
});

describe("completeManifestFlow", () => {
  it("refuses a state mismatch without calling GitHub", async () => {
    const outcome = await completeManifestFlow({
      code: "code-1",
      state: "from-url",
      expectedState: "from-cookie",
    });
    expect(outcome).toEqual({ ok: false, reason: "STATE_MISMATCH" });
    expect(mockCreateFromManifest).not.toHaveBeenCalled();
  });

  it("refuses a missing cookie without calling GitHub", async () => {
    const outcome = await completeManifestFlow({
      code: "code-1",
      state: "from-url",
      expectedState: undefined,
    });
    expect(outcome).toEqual({ ok: false, reason: "STATE_MISMATCH" });
    expect(mockCreateFromManifest).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "../../app/installations", "a b"])(
    "refuses the code %j without calling GitHub",
    async (code) => {
      const outcome = await completeManifestFlow({
        code,
        state: "s1",
        expectedState: "s1",
      });
      expect(outcome).toEqual({ ok: false, reason: "INVALID_CODE" });
      expect(mockCreateFromManifest).not.toHaveBeenCalled();
    }
  );

  it("converts the code when the state matches", async () => {
    mockCreateFromManifest.mockResolvedValue({ data: conversion() });
    const outcome = await completeManifestFlow({
      code: "a180b1a3d263c81bc6441d7b990bae27d4c10679",
      state: "s1",
      expectedState: "s1",
    });
    expect(outcome.ok).toBe(true);
    expect(mockCreateFromManifest).toHaveBeenCalledWith({
      code: "a180b1a3d263c81bc6441d7b990bae27d4c10679",
    });
  });
});

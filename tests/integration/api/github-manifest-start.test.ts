import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { POST } from "@/app/api/integrations/github/manifest/route";
import { GITHUB_APP_ENV_KEYS } from "@/lib/env";

const HTTPS_STATE_COOKIE = "__Host-vibeaudit.github-app-state";
const HTTP_STATE_COOKIE = "vibeaudit.github-app-state";

const PEM_BASE64 = Buffer.from(
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEtest\n-----END RSA PRIVATE KEY-----\n"
).toString("base64");

function req(body: unknown) {
  return new NextRequest("http://localhost/api/integrations/github/manifest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// The Set-Cookie header split into its parts: "name=value", then attributes.
function setCookieParts(res: Response): string[] {
  return (res.headers.get("set-cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
}

function configureGithubApp() {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = PEM_BASE64;
  process.env.GITHUB_APP_CLIENT_ID = "Iv1.test";
  process.env.GITHUB_APP_CLIENT_SECRET = "secret";
  process.env.GITHUB_APP_WEBHOOK_SECRET = "whsec";
  process.env.GITHUB_APP_SLUG = "vibeaudit-test";
}

const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...originalEnv };
  for (const key of GITHUB_APP_ENV_KEYS) delete process.env[key];
  process.env.AUTH_URL = "https://audit.example.com";
  mockAuth.mockResolvedValue({ user: { id: "admin-1", isSuperAdmin: true } });
});

afterEach(() => {
  process.env = originalEnv;
});

describe("POST /api/integrations/github/manifest", () => {
  it("returns 401 without a session", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await POST(req({}));
    expect(res.status).toBe(401);
  });

  it("returns 403 for a user who is not the super-admin", async () => {
    mockAuth.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: false } });
    const res = await POST(req({}));
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("returns 409 when the instance already has a GitHub App", async () => {
    configureGithubApp();
    const res = await POST(req({}));
    expect(res.status).toBe(409);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it.each(["-acme", "acme_inc", "a".repeat(40), "acme/../x"])(
    "returns 400 for the org name %j",
    async (org) => {
      const res = await POST(req({ org }));
      expect(res.status).toBe(400);
    }
  );

  it("starts the flow on the personal account and pins the state in a cookie", async () => {
    const res = await POST(req({ org: "" }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      action: string;
      manifest: { url: string; redirect_url: string };
    };

    const cookie = res.cookies.get(HTTPS_STATE_COOKIE);
    expect(cookie?.value).toMatch(/^[0-9a-f]{64}$/);

    const action = new URL(body.action);
    expect(`${action.origin}${action.pathname}`).toBe(
      "https://github.com/settings/apps/new"
    );
    expect(action.searchParams.get("state")).toBe(cookie?.value);
    expect(body.manifest.url).toBe("https://audit.example.com");
    expect(body.manifest.redirect_url).toBe(
      "https://audit.example.com/settings/github-app"
    );

  });

  it("names the state cookie __Host- on an https instance, with the attributes the prefix requires", async () => {
    const res = await POST(req({}));
    expect(res.status).toBe(200);

    const [nameValue, ...attributes] = setCookieParts(res);
    expect(nameValue).toMatch(/^__Host-vibeaudit\.github-app-state=[0-9a-f]{64}$/);
    expect(attributes).toContain("Path=/");
    expect(attributes).toContain("Secure");
    expect(attributes).toContain("HttpOnly");
    expect(attributes.some((part) => /^SameSite=lax$/i.test(part))).toBe(true);
    expect(attributes).toContain("Max-Age=3600");
    expect(attributes.some((part) => /^Domain=/i.test(part))).toBe(false);
    expect(res.cookies.get(HTTP_STATE_COOKIE)).toBeUndefined();
  });

  it("targets the organization when one is given", async () => {
    const res = await POST(req({ org: "acme-inc" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { action: string };
    expect(new URL(body.action).pathname).toBe(
      "/organizations/acme-inc/settings/apps/new"
    );
  });

  it("sets a Secure __Host- cookie when AUTH_URL writes the https scheme in capitals", async () => {
    // URL schemes are case-insensitive; sessionCookieNames() treats them so too.
    process.env.AUTH_URL = "HTTPS://audit.example.com";
    const res = await POST(req({}));
    expect(res.status).toBe(200);
    expect(res.cookies.get(HTTPS_STATE_COOKIE)?.value).toMatch(/^[0-9a-f]{64}$/);
    expect(setCookieParts(res)).toContain("Secure");
  });

  it("sets an unprefixed, non-Secure cookie on Path=/ on an http instance", async () => {
    process.env.AUTH_URL = "http://localhost:3135";
    const res = await POST(req({}));
    expect(res.status).toBe(200);

    const [nameValue, ...attributes] = setCookieParts(res);
    expect(nameValue).toMatch(/^vibeaudit\.github-app-state=[0-9a-f]{64}$/);
    expect(attributes).toContain("Path=/");
    expect(attributes).not.toContain("Secure");
    expect(attributes.some((part) => /^Domain=/i.test(part))).toBe(false);
    expect(res.cookies.get(HTTPS_STATE_COOKIE)).toBeUndefined();
  });
});

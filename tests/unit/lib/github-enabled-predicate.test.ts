/**
 * Two predicates say "GitHub is on". src/lib/auth.ts
 * registers the GitHub provider when GITHUB_APP_CLIENT_ID and
 * GITHUB_APP_CLIENT_SECRET are set (2 variables, read from process.env). The
 * auth pages show "Continue with GitHub" when isGithubAppEnabled() is true (all
 * 6 GITHUB_APP_* variables). They agree only while validateEnv() rejects a
 * partial set. If that rule gets weaker, the button shows without a provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GITHUB_APP_ENV_KEYS, type GithubAppEnvKey } from "@/lib/env";

interface CapturedAuthConfig {
  providers: { id: string }[];
}

const captured = vi.hoisted(() => ({
  config: null as CapturedAuthConfig | null,
}));

// The capture technique of tests/unit/lib/auth-github-provider.test.ts: the
// next-auth mock keeps the config that src/lib/auth.ts builds at import time.
vi.mock("next-auth", () => ({
  default: (config: CapturedAuthConfig) => {
    captured.config = config;
    return { handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() };
  },
  // src/lib/auth/login-attempts.ts extends it at import.
  CredentialsSignin: class extends Error {},
}));

vi.mock("@auth/prisma-adapter", () => ({
  PrismaAdapter: () => ({}),
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ set: vi.fn() })),
}));

vi.mock("next-auth/providers/github", () => ({
  default: (options: Record<string, unknown>) => ({ id: "github", options }),
}));

vi.mock("next-auth/providers/credentials", () => ({
  default: (options: Record<string, unknown>) => ({ id: "credentials", options }),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: vi.fn() }, account: { findUnique: vi.fn() } },
}));

vi.mock("@/lib/auth/bootstrap-user", () => ({
  isSignupOpen: vi.fn(),
  createUserWithBootstrap: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const FULL_SET: Record<GithubAppEnvKey, string> = {
  GITHUB_APP_ID: "12345",
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(
    "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n"
  ).toString("base64"),
  GITHUB_APP_CLIENT_ID: "Iv1.client",
  GITHUB_APP_CLIENT_SECRET: "client-secret",
  GITHUB_APP_WEBHOOK_SECRET: "webhook-secret",
  GITHUB_APP_SLUG: "vibeaudit-test",
};

// Every non-empty subset of GITHUB_APP_ENV_KEYS except the full set.
const PARTIAL_SETS: GithubAppEnvKey[][] = [];
for (let mask = 1; mask < (1 << GITHUB_APP_ENV_KEYS.length) - 1; mask++) {
  PARTIAL_SETS.push(GITHUB_APP_ENV_KEYS.filter((_, index) => mask & (1 << index)));
}

const originalEnv = { ...process.env };

function setGithubAppEnv(keys: readonly GithubAppEnvKey[]) {
  for (const key of GITHUB_APP_ENV_KEYS) delete process.env[key];
  for (const key of keys) process.env[key] = FULL_SET[key];
}

async function authRegistersGithub(): Promise<boolean> {
  vi.resetModules();
  captured.config = null;
  await import("@/lib/auth");
  if (!captured.config) throw new Error("next-auth config not captured");
  return captured.config.providers.some((provider) => provider.id === "github");
}

async function githubAppEnabled(): Promise<boolean> {
  const { isGithubAppEnabled } = await import("@/lib/env");
  return isGithubAppEnabled();
}

beforeEach(() => {
  process.env = { ...originalEnv };
});

afterEach(() => {
  process.env = originalEnv;
});

describe("GitHub enabled: auth.ts provider vs isGithubAppEnabled()", () => {
  it("both say on with the full GITHUB_APP_* set", async () => {
    setGithubAppEnv(GITHUB_APP_ENV_KEYS);

    const registered = await authRegistersGithub();

    expect(registered).toBe(true);
    expect(await githubAppEnabled()).toBe(registered);
  });

  it("both say off with no GITHUB_APP_* variable", async () => {
    setGithubAppEnv([]);

    const registered = await authRegistersGithub();

    expect(registered).toBe(false);
    expect(await githubAppEnabled()).toBe(registered);
  });

  it("covers every partial set", () => {
    expect(PARTIAL_SETS).toHaveLength(2 ** GITHUB_APP_ENV_KEYS.length - 2);
  });

  // A partial set is where the two predicates could disagree (for example
  // CLIENT_ID + CLIENT_SECRET alone). validateEnv() must refuse it.
  it.each(PARTIAL_SETS.map((keys) => [keys.join(" + "), keys] as const))(
    "validateEnv() rejects the partial set %s",
    async (_label, keys) => {
      setGithubAppEnv(keys);

      const { validateEnv } = await import("@/lib/env");

      expect(() => validateEnv()).toThrow("Environment validation failed");
    }
  );
});

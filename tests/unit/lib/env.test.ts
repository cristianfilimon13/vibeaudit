// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import { parse } from "dotenv";

// The value a key gets when a dotenv text loads, read with dotenv's own parser.
// A later assignment wins over an earlier one, and dotenv accepts both
// `KEY=value` and `KEY: value`, so a pin on the template reads what the loader reads.
function loadedValue(text: string, key: string): string | undefined {
  return parse(text)[key];
}

describe("loadedValue", () => {
  it("reads the value the loader gives the key, a later colon assignment included", () => {
    const text = 'A=1\n# A=2\nexport A="3"\nB=true\nB: false\nC=x # note\n';

    expect(loadedValue(text, "A")).toBe("3");
    expect(loadedValue(text, "B")).toBe("false");
    expect(loadedValue(text, "C")).toBe("x");
    expect(loadedValue(text, "D")).toBeUndefined();
  });
});

// We test validateEnv by importing fresh each time
describe("validateEnv", () => {
  const originalEnv = process.env;
  const privateKeyPem = "-----BEGIN PRIVATE KEY-----\ntest-key\n-----END PRIVATE KEY-----";
  const privateKeyBase64 = Buffer.from(privateKeyPem, "utf8").toString("base64");

  const clearGithubAppEnv = () => {
    delete process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_PRIVATE_KEY_BASE64;
    delete process.env.GITHUB_APP_CLIENT_ID;
    delete process.env.GITHUB_APP_CLIENT_SECRET;
    delete process.env.GITHUB_APP_WEBHOOK_SECRET;
    delete process.env.GITHUB_APP_SLUG;
  };

  const setGithubAppEnv = () => {
    process.env.GITHUB_APP_ID = "12345";
    process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = privateKeyBase64;
    process.env.GITHUB_APP_CLIENT_ID = "Iv1.client";
    process.env.GITHUB_APP_CLIENT_SECRET = "client-secret";
    process.env.GITHUB_APP_WEBHOOK_SECRET = "webhook-secret";
    process.env.GITHUB_APP_SLUG = "vibeaudit";
  };

  // Every production rule is met, so a case can break exactly one of them.
  const setProductionEnv = () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "production-auth-secret-for-test-minimum-32ch";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "https://vibeaudit.test";
    process.env.QUEUE_SIGNING_SECRET = "production-signing-secret-for-test-minimum-32ch";
    process.env.QUEUE_SIGNING_ENFORCE = "true";
    process.env.REDIS_URL = "rediss://:redis-pass@localhost:6379";
    process.env.REDIS_PASSWORD = "redis-pass";
  };

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    clearGithubAppEnv();
  });

  it("passes with required env vars", async () => {
    process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
    process.env.AUTH_SECRET = "test-secret-123";

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.DATABASE_URL).toBe("postgresql://test:test@localhost:5432/test");
    expect(result.AUTH_SECRET).toBe("test-secret-123");
  });

  it("throws when DATABASE_URL is missing", async () => {
    delete process.env.DATABASE_URL;
    process.env.AUTH_SECRET = "test-secret";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("Environment validation failed");
  });

  it("throws when AUTH_SECRET is missing", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    delete process.env.AUTH_SECRET;

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("Environment validation failed");
  });

  it("applies defaults for optional vars", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.NEXT_PUBLIC_APP_URL).toBe("http://localhost:3135");
  });

  it("accepts missing AUTH_URL outside production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "development";
    delete process.env.AUTH_URL;

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUTH_URL).toBeUndefined();
  });

  it("requires AUTH_URL in production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "production";
    delete process.env.AUTH_URL;

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("AUTH_URL");
  });

  it("requires AUTH_URL in production when set blank", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("AUTH_URL");
  });

  it("rejects invalid AUTH_URL", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.AUTH_URL = "not-a-url";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("AUTH_URL must be a valid URL");
  });

  it("accepts absence of github integration env vars", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    delete process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
    delete process.env.CLONE_BASE_DIR;

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.GITHUB_TOKEN_ENCRYPTION_KEY).toBeUndefined();
    expect(result.CLONE_BASE_DIR).toBeUndefined();
  });

  it("treats all-absent GitHub App env vars as disabled", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    clearGithubAppEnv();

    const { validateEnv, isGithubAppEnabled } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.GITHUB_APP_ID).toBeUndefined();
    expect(isGithubAppEnabled()).toBe(false);
  });

  it("accepts a complete GitHub App env group", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    setGithubAppEnv();

    const { validateEnv, isGithubAppEnabled, getGithubAppPrivateKey } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.GITHUB_APP_ID).toBe("12345");
    expect(isGithubAppEnabled()).toBe(true);
    expect(getGithubAppPrivateKey()).toMatch(/^-----BEGIN/);
  });

  it("rejects a partial GitHub App env group with the missing key named", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    setGithubAppEnv();
    delete process.env.GITHUB_APP_WEBHOOK_SECRET;

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("GITHUB_APP_WEBHOOK_SECRET");
  });

  it("rejects invalid GitHub App private key base64", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    setGithubAppEnv();
    process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = "not base64!";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("valid base64");
  });

  it("rejects GitHub App private key base64 that is not a PEM", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    setGithubAppEnv();
    process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = Buffer.from("not a pem", "utf8").toString("base64");

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("private key PEM");
  });

  it("accepts valid 64-char hex GITHUB_TOKEN_ENCRYPTION_KEY", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.GITHUB_TOKEN_ENCRYPTION_KEY = "a".repeat(64);

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.GITHUB_TOKEN_ENCRYPTION_KEY).toBe("a".repeat(64));
  });

  it("rejects GITHUB_TOKEN_ENCRYPTION_KEY of wrong length", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.GITHUB_TOKEN_ENCRYPTION_KEY = "short";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("Environment validation failed");
  });

  it("rejects GITHUB_TOKEN_ENCRYPTION_KEY with non-hex chars", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.GITHUB_TOKEN_ENCRYPTION_KEY = "z".repeat(64);

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("Environment validation failed");
  });

  it("treats blank optional encryption keys as absent outside production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "development";
    process.env.GITHUB_TOKEN_ENCRYPTION_KEY = "";
    process.env.ANTHROPIC_KEY_ENCRYPTION_KEY = "";

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.GITHUB_TOKEN_ENCRYPTION_KEY).toBeUndefined();
    expect(result.ANTHROPIC_KEY_ENCRYPTION_KEY).toBeUndefined();
  });

  it("treats blank optional encryption keys as absent in production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "production-auth-secret-for-test-minimum-32ch";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "https://vibeaudit.test";
    process.env.QUEUE_SIGNING_SECRET = "production-signing-secret-for-test-minimum-32ch";
    process.env.QUEUE_SIGNING_ENFORCE = "true";
    process.env.REDIS_URL = "rediss://:redis-pass@localhost:6379";
    process.env.REDIS_PASSWORD = "redis-pass";
    process.env.GITHUB_TOKEN_ENCRYPTION_KEY = "";
    process.env.ANTHROPIC_KEY_ENCRYPTION_KEY = "";

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.GITHUB_TOKEN_ENCRYPTION_KEY).toBeUndefined();
    expect(result.ANTHROPIC_KEY_ENCRYPTION_KEY).toBeUndefined();
  });

  it("ignores the variables an older .env may still set", async () => {
    // The schema no longer reads these 4 variables. Zod strips unknown keys,
    // so an old .env that still sets them boots.
    const removed: Record<string, string> = {
      OAUTH_TOKEN_ENCRYPTION_KEY: "c".repeat(64),
      AUDIT_OPENROUTER_GLOBAL_TIMEOUT_MS: "600000",
      SENTRY_ORG: "acme",
      SENTRY_PROJECT: "vibeaudit",
    };
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    Object.assign(process.env, removed);

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    for (const key of Object.keys(removed)) {
      expect(result).not.toHaveProperty(key);
    }
  });

  it("rejects the QUEUE_SIGNING_SECRET placeholder shipped in .env.example in production", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const envExample = readFileSync(join(process.cwd(), ".env.example"), "utf8");
    const placeholder = loadedValue(envExample, "QUEUE_SIGNING_SECRET") ?? "";
    // A boolean, so a failure does not print the template's value.
    expect(placeholder !== "", "QUEUE_SIGNING_SECRET has a value").toBe(true);

    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "https://vibeaudit.test";
    process.env.QUEUE_SIGNING_SECRET = placeholder;

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("QUEUE_SIGNING_SECRET");
  });

  it("ships the AUTH_SECRET placeholder and QUEUE_SIGNING_ENFORCE=true in .env.example", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const envExample = readFileSync(join(process.cwd(), ".env.example"), "utf8");
    const authSecret = loadedValue(envExample, "AUTH_SECRET");
    const enforce = loadedValue(envExample, "QUEUE_SIGNING_ENFORCE");

    const { EXAMPLE_AUTH_SECRET } = await import("@/lib/env");
    expect(EXAMPLE_AUTH_SECRET).toBeTypeOf("string");
    // Booleans, so a failure does not print the template's values.
    expect(authSecret === EXAMPLE_AUTH_SECRET, "AUTH_SECRET").toBe(true);
    expect(enforce === "true", "QUEUE_SIGNING_ENFORCE").toBe(true);
  });

  it("rejects the AUTH_SECRET placeholder from .env.example in production", async () => {
    setProductionEnv();
    const { validateEnv, EXAMPLE_AUTH_SECRET } = await import("@/lib/env");
    process.env.AUTH_SECRET = EXAMPLE_AUTH_SECRET;

    expect(() => validateEnv()).toThrow(/AUTH_SECRET: .*placeholder from \.env\.example/);
  });

  // Earlier releases shipped this value in .env.example. It is 36 characters,
  // so the length rule alone lets an old hand-copied file through.
  it("rejects the AUTH_SECRET placeholder that older .env.example files shipped, in production", async () => {
    setProductionEnv();
    process.env.AUTH_SECRET = "generate-with-openssl-rand-base64-32";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow(/AUTH_SECRET: .*placeholder from \.env\.example/);
  });

  it("rejects an AUTH_SECRET of 31 characters in production", async () => {
    setProductionEnv();
    process.env.AUTH_SECRET = "a".repeat(31);

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow(/AUTH_SECRET: .*at least 32 characters in production/);
  });

  it("accepts an AUTH_SECRET of 32 characters in production", async () => {
    setProductionEnv();
    process.env.AUTH_SECRET = "a".repeat(32);

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUTH_SECRET).toBe("a".repeat(32));
  });

  it("accepts the AUTH_SECRET placeholder outside production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.NODE_ENV = "development";
    const { validateEnv, EXAMPLE_AUTH_SECRET } = await import("@/lib/env");
    process.env.AUTH_SECRET = EXAMPLE_AUTH_SECRET;

    expect(validateEnv().AUTH_SECRET).toBe(EXAMPLE_AUTH_SECRET);
  });

  it("accepts missing Resend vars outside production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "development";
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.RESEND_API_KEY).toBeUndefined();
    expect(result.EMAIL_FROM).toBe("VibeAudit <notifications@example.com>");
  });

  it("allows missing RESEND_API_KEY in production (email delivery is optional)", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "production-auth-secret-for-test-minimum-32ch";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "https://vibeaudit.test";
    process.env.QUEUE_SIGNING_SECRET = "production-signing-secret-for-test-minimum-32ch";
    process.env.QUEUE_SIGNING_ENFORCE = "true";
    process.env.REDIS_URL = "rediss://:redis-pass@localhost:6379";
    process.env.REDIS_PASSWORD = "redis-pass";
    delete process.env.RESEND_API_KEY;

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.RESEND_API_KEY).toBeUndefined();
  });

  it("requires REDIS_URL in production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "https://vibeaudit.test";
    process.env.QUEUE_SIGNING_SECRET = "production-signing-secret-for-test-minimum-32ch";
    process.env.REDIS_PASSWORD = "redis-pass";
    delete process.env.REDIS_URL;

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("REDIS_URL");
  });

  // The self-hosted compose runs Redis plaintext on an internal network, so a
  // redis:// URL is valid in production as long as the password is set.
  it("accepts a plaintext redis:// URL with REDIS_PASSWORD in production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "production-auth-secret-for-test-minimum-32ch";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "http://localhost:3135";
    process.env.QUEUE_SIGNING_SECRET = "production-signing-secret-for-test-minimum-32ch";
    process.env.QUEUE_SIGNING_ENFORCE = "true";
    process.env.REDIS_PASSWORD = "redis-pass";
    process.env.REDIS_URL = "redis://:redis-pass@redis:6379";

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().REDIS_URL).toBe("redis://:redis-pass@redis:6379");
  });

  it("rejects a plaintext redis:// URL without REDIS_PASSWORD in production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "http://localhost:3135";
    process.env.QUEUE_SIGNING_SECRET = "production-signing-secret-for-test-minimum-32ch";
    process.env.REDIS_URL = "redis://redis:6379";
    delete process.env.REDIS_PASSWORD;

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("REDIS_PASSWORD is required in production");
  });

  it("requires REDIS_PASSWORD in production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "https://vibeaudit.test";
    process.env.QUEUE_SIGNING_SECRET = "production-signing-secret-for-test-minimum-32ch";
    process.env.REDIS_URL = "rediss://:redis-pass@localhost:6379";
    delete process.env.REDIS_PASSWORD;

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("REDIS_PASSWORD");
  });

  it("rejects enforce mode with the dev placeholder signing secret in production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "https://vibeaudit.test";
    process.env.REDIS_URL = "rediss://:redis-pass@localhost:6379";
    process.env.REDIS_PASSWORD = "redis-pass";
    process.env.QUEUE_SIGNING_ENFORCE = "true";
    process.env.QUEUE_SIGNING_SECRET =
      "dev-queue-signing-secret-change-before-production";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("QUEUE_SIGNING_SECRET");
  });

  it("defaults QUEUE_SIGNING_ENFORCE to true", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "development";
    delete process.env.QUEUE_SIGNING_ENFORCE;

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().QUEUE_SIGNING_ENFORCE).toBe(true);
  });

  // A blank value parses as off, so production refuses it like "false".
  it.each(["", "false", "0"])(
    "rejects QUEUE_SIGNING_ENFORCE=%j in production",
    async (value) => {
      setProductionEnv();
      process.env.QUEUE_SIGNING_ENFORCE = value;

      const { validateEnv } = await import("@/lib/env");
      expect(() => validateEnv()).toThrow(
        /QUEUE_SIGNING_ENFORCE: .*must be true in production/
      );
    }
  );

  it("defaults QUEUE_SIGNING_ENFORCE to true in production when unset", async () => {
    setProductionEnv();
    delete process.env.QUEUE_SIGNING_ENFORCE;

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().QUEUE_SIGNING_ENFORCE).toBe(true);
  });

  it("accepts QUEUE_SIGNING_ENFORCE=false outside production", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "development";
    process.env.QUEUE_SIGNING_ENFORCE = "false";

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().QUEUE_SIGNING_ENFORCE).toBe(false);
  });

  it("accepts development without REDIS_URL/REDIS_PASSWORD or a real signing secret", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.NODE_ENV = "development";
    delete process.env.REDIS_URL;
    delete process.env.REDIS_PASSWORD;
    delete process.env.QUEUE_SIGNING_SECRET;
    // Unset so the schema default (true) applies — the global test setup sets
    // this to "false" for the worker tests.
    delete process.env.QUEUE_SIGNING_ENFORCE;

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.REDIS_URL).toBeUndefined();
    expect(result.REDIS_PASSWORD).toBeUndefined();
    expect(result.QUEUE_SIGNING_ENFORCE).toBe(true);
  });

  it("sets auth trustHost true outside production", async () => {
    process.env.NODE_ENV = "development";

    const authConfig = (await import("@/lib/auth.config")).default;
    expect(authConfig.trustHost).toBe(true);
  });

  it("keeps auth trustHost true in production while AUTH_URL pins the request URL", async () => {
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "https://vibeaudit.test";

    const authConfig = (await import("@/lib/auth.config")).default;
    expect(authConfig.trustHost).toBe(true);
  });

  it("does not reject production Auth.js session requests as untrusted host", async () => {
    process.env.NODE_ENV = "production";
    process.env.AUTH_URL = "https://vibeaudit.test";

    const [{ Auth }, authConfigModule] = await Promise.all([
      import("@auth/core"),
      import("@/lib/auth.config"),
    ]);
    const response = await Auth(
      new Request("https://malicious.test/api/auth/session"),
      {
        ...authConfigModule.default,
        basePath: "/api/auth",
        secret: "test-secret",
        providers: [],
      }
    );

    expect(response.status).not.toBe(500);
    await expect(response.text()).resolves.not.toContain("UntrustedHost");
  });

  it("applies AUDIT_GRAPH defaults when env vars are absent", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    delete process.env.AUDIT_GRAPH_INDEXING_ENABLED;
    delete process.env.AUDIT_GRAPH_MAX_REPO_MB;
    delete process.env.AUDIT_GRAPH_COCHANGE_WINDOW_DAYS;
    delete process.env.AUDIT_GRAPH_COCHANGE_MAX_PAIRS;
    delete process.env.AUDIT_GRAPH_CONCURRENT_INDEX;

    const { validateEnv } = await import("@/lib/env");
    const result = validateEnv();
    expect(result.AUDIT_GRAPH_INDEXING_ENABLED).toBe(false);
    expect(result.AUDIT_GRAPH_MAX_REPO_MB).toBe(500);
    expect(result.AUDIT_GRAPH_COCHANGE_WINDOW_DAYS).toBe(180);
    expect(result.AUDIT_GRAPH_COCHANGE_MAX_PAIRS).toBe(5000);
    expect(result.AUDIT_GRAPH_CONCURRENT_INDEX).toBe(1);
  });

  it("treats AUDIT_GRAPH_INDEXING_ENABLED='false' as false", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.AUDIT_GRAPH_INDEXING_ENABLED = "false";

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUDIT_GRAPH_INDEXING_ENABLED).toBe(false);
  });

  it("treats AUDIT_GRAPH_INDEXING_ENABLED='0' as false", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.AUDIT_GRAPH_INDEXING_ENABLED = "0";

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUDIT_GRAPH_INDEXING_ENABLED).toBe(false);
  });

  it("treats AUDIT_GRAPH_INDEXING_ENABLED='true' as true", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.AUDIT_GRAPH_INDEXING_ENABLED = "true";

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUDIT_GRAPH_INDEXING_ENABLED).toBe(true);
  });

  it("defaults AUDIT_AUTO_START_ENABLED to true", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    delete process.env.AUDIT_AUTO_START_ENABLED;

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUDIT_AUTO_START_ENABLED).toBe(true);
  });

  it.each([
    [undefined, true],
    ["false", false],
  ] as const)("parses AUDIT_DOMAIN_MATCH_ENABLED=%s", async (value, expected) => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    if (value === undefined) {
      delete process.env.AUDIT_DOMAIN_MATCH_ENABLED;
    } else {
      process.env.AUDIT_DOMAIN_MATCH_ENABLED = value;
    }

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUDIT_DOMAIN_MATCH_ENABLED).toBe(expected);
  });

  it.each([
    [undefined, undefined],
    ["", undefined],
    ["  ", undefined],
    ["10", 10],
    ["0", 0],
  ] as const)("parses DEFAULT_PROJECT_CAP_USD=%j (unset or blank means no cap)", async (value, expected) => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    if (value === undefined) {
      delete process.env.DEFAULT_PROJECT_CAP_USD;
    } else {
      process.env.DEFAULT_PROJECT_CAP_USD = value;
    }

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().DEFAULT_PROJECT_CAP_USD).toBe(expected);
  });

  it("rejects a negative DEFAULT_PROJECT_CAP_USD", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.DEFAULT_PROJECT_CAP_USD = "-1";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("Environment validation failed");
  });

  it("defaults ALLOW_SIGNUP to false (registration closes after the first account)", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    delete process.env.ALLOW_SIGNUP;

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().ALLOW_SIGNUP).toBe(false);
  });

  it("treats ALLOW_SIGNUP='true' as true", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.ALLOW_SIGNUP = "true";

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().ALLOW_SIGNUP).toBe(true);
  });

  it("rejects ALLOW_SIGNUP with an unsupported value", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.ALLOW_SIGNUP = "sometimes";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("ALLOW_SIGNUP");
  });

  it("defaults AUDIT_REFINEMENT_REVIEWER_BUDGET_USD to 0.5", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    delete process.env.AUDIT_REFINEMENT_REVIEWER_BUDGET_USD;

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUDIT_REFINEMENT_REVIEWER_BUDGET_USD).toBe(0.5);
  });

  it("parses AUDIT_REFINEMENT_REVIEWER_BUDGET_USD as a number", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.AUDIT_REFINEMENT_REVIEWER_BUDGET_USD = "1.75";

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUDIT_REFINEMENT_REVIEWER_BUDGET_USD).toBe(1.75);
  });

  const QUALITY_CALL_CAPS = [
    ["AUDIT_REFINEMENT_REVIEWER_MAX_CALLS", 50],
    ["AUDIT_RECONCILE_RESCAN_MAX_CALLS", 50],
    ["AUDIT_RECONCILE_MATCH_MAX_CALLS", 100],
  ] as const;

  it.each(QUALITY_CALL_CAPS)("defaults %s to %i", async (name, expected) => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    delete process.env[name];

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv()[name]).toBe(expected);
  });

  it.each(QUALITY_CALL_CAPS)("reads %s when it is set", async (name) => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env[name] = "7";

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv()[name]).toBe(7);
  });

  it.each(
    QUALITY_CALL_CAPS.flatMap(([name]) => [
      [name, "0"],
      [name, "-5"],
      [name, "2.5"],
    ])
  )("refuses %s=%s", async (name, value) => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env[name] = value;

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow(name);
  });

  it("treats AUDIT_AUTO_START_ENABLED='false' as false", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.AUDIT_AUTO_START_ENABLED = "false";

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUDIT_AUTO_START_ENABLED).toBe(false);
  });

  it("rejects AUDIT_GRAPH_INDEXING_ENABLED with unsupported value", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.AUDIT_GRAPH_INDEXING_ENABLED = "maybe";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("Environment validation failed");
  });

  it("rejects AUDIT_GRAPH_MAX_REPO_MB when not numeric", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.AUDIT_GRAPH_MAX_REPO_MB = "invalid";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("Environment validation failed");
  });

  it("leaves CODEX_HOME undefined when unset and routes it when set", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    delete process.env.CODEX_HOME;

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().CODEX_HOME).toBeUndefined();

    process.env.CODEX_HOME = "/var/lib/vibeaudit/codex";
    expect(validateEnv().CODEX_HOME).toBe("/var/lib/vibeaudit/codex");
  });

  it.each([
    [undefined, []],
    ["", []],
    ["AWS_REGION", ["AWS_REGION"]],
    [" AWS_REGION , ,CLAUDE_CODE_USE_BEDROCK,", ["AWS_REGION", "CLAUDE_CODE_USE_BEDROCK"]],
  ] as const)("parses AUDIT_CLI_ENV_PASSTHROUGH=%j into a list of names", async (value, expected) => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    if (value === undefined) {
      delete process.env.AUDIT_CLI_ENV_PASSTHROUGH;
    } else {
      process.env.AUDIT_CLI_ENV_PASSTHROUGH = value;
    }

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().AUDIT_CLI_ENV_PASSTHROUGH).toEqual(expected);
  });

  // The passthrough is the way out for a non-standard CLI login. It must never
  // hand the CLI one of the app's own settings, even by a config mistake.
  it.each(["DATABASE_URL", "AUTH_SECRET", "ANTHROPIC_KEY_ENCRYPTION_KEY", "CODEX_HOME", "POSTGRES_PASSWORD"])(
    "refuses to start when AUDIT_CLI_ENV_PASSTHROUGH lists the app setting %s",
    async (name) => {
      process.env.DATABASE_URL = "postgresql://test@localhost/test";
      process.env.AUTH_SECRET = "secret";
      process.env.AUDIT_CLI_ENV_PASSTHROUGH = `AWS_REGION,${name}`;

      const { validateEnv } = await import("@/lib/env");
      expect(() => validateEnv()).toThrow(
        new RegExp(`AUDIT_CLI_ENV_PASSTHROUGH: .*${name}`)
      );
    }
  );

  it("defaults RATE_LIMIT_CLONE_PER_MIN to 5 and parses a set value", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    delete process.env.RATE_LIMIT_CLONE_PER_MIN;

    const { validateEnv } = await import("@/lib/env");
    expect(validateEnv().RATE_LIMIT_CLONE_PER_MIN).toBe(5);

    process.env.RATE_LIMIT_CLONE_PER_MIN = "2";
    expect(validateEnv().RATE_LIMIT_CLONE_PER_MIN).toBe(2);
  });

  it("rejects a RATE_LIMIT_CLONE_PER_MIN of 0", async () => {
    process.env.DATABASE_URL = "postgresql://test@localhost/test";
    process.env.AUTH_SECRET = "secret";
    process.env.RATE_LIMIT_CLONE_PER_MIN = "0";

    const { validateEnv } = await import("@/lib/env");
    expect(() => validateEnv()).toThrow("Environment validation failed");
  });

  it("lists RATE_LIMIT_CLONE_PER_MIN in .env.example", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const envExample = readFileSync(join(process.cwd(), ".env.example"), "utf8");

    expect(/^#?\s*RATE_LIMIT_CLONE_PER_MIN=/m.test(envExample), "RATE_LIMIT_CLONE_PER_MIN").toBe(true);
  });

  it("lists CODEX_HOME and AUDIT_CLI_ENV_PASSTHROUGH in .env.example", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const envExample = readFileSync(join(process.cwd(), ".env.example"), "utf8");

    // Booleans, so a failure does not print the whole template.
    expect(/^#?\s*CODEX_HOME=/m.test(envExample), "CODEX_HOME").toBe(true);
    expect(/^#?\s*AUDIT_CLI_ENV_PASSTHROUGH=/m.test(envExample), "AUDIT_CLI_ENV_PASSTHROUGH").toBe(true);
  });
});

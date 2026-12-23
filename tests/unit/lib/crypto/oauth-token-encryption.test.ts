import { createCipheriv, randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({ log: mockLog }));

import {
  decryptOAuthToken,
  encryptOAuthToken,
} from "@/lib/crypto/oauth-token-encryption";

const TEST_AUTH_SECRET = "test-auth-secret-value-for-hkdf-derivation";
const ORIGINAL_AUTH_SECRET = process.env.AUTH_SECRET;
const UNSUPPORTED_FORMAT =
  "Unsupported OAuth token format: only v2: tokens can be decrypted";

// A token in the retired "v1:" format: AES-256-GCM under a dedicated hex key.
function makeV1Token(plaintext: string): string {
  const key = Buffer.from("c".repeat(64), "hex");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const payload = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString(
    "base64"
  );
  return `v1:${payload}`;
}

function expectNothingLogged() {
  expect(mockLog.info).not.toHaveBeenCalled();
  expect(mockLog.warn).not.toHaveBeenCalled();
  expect(mockLog.error).not.toHaveBeenCalled();
  expect(mockLog.debug).not.toHaveBeenCalled();
}

describe("oauth-token-encryption", () => {
  beforeEach(() => {
    process.env.AUTH_SECRET = TEST_AUTH_SECRET;
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (ORIGINAL_AUTH_SECRET === undefined) {
      delete process.env.AUTH_SECRET;
    } else {
      process.env.AUTH_SECRET = ORIGINAL_AUTH_SECRET;
    }
  });

  it("roundtrips an OAuth token without storing plaintext", () => {
    const token = "gho_oauth_secret_value_1234567890";
    const encrypted = encryptOAuthToken(token);

    expect(encrypted).not.toContain(token);
    expect(decryptOAuthToken(encrypted)).toBe(token);
  });

  it("prefixes stored tokens with v2", () => {
    expect(encryptOAuthToken("oauth-token")).toMatch(/^v2:/);
  });

  it("rejects a legacy v1 token without logging it", () => {
    const legacyToken = makeV1Token("legacy-oauth-token");

    let thrown: unknown;
    try {
      decryptOAuthToken(legacyToken);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(UNSUPPORTED_FORMAT);
    expect((thrown as Error).message).not.toContain(legacyToken.slice(3));
    expectNothingLogged();
  });

  it.each([
    ["a cleartext token", "gho_legacy_cleartext_token_123"],
    ["an empty value", ""],
  ])("rejects %s without logging it", (_label, stored) => {
    let thrown: unknown;
    try {
      decryptOAuthToken(stored);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(UNSUPPORTED_FORMAT);
    if (stored) expect((thrown as Error).message).not.toContain(stored);
    expectNothingLogged();
  });

  it("requires a configured auth secret", () => {
    delete process.env.AUTH_SECRET;

    expect(() => encryptOAuthToken("oauth-token")).toThrow(
      /AUTH_SECRET is not set/
    );
    expect(() => decryptOAuthToken("v2:abc")).toThrow(/AUTH_SECRET is not set/);
  });

  it("rejects a short auth secret", () => {
    process.env.AUTH_SECRET = "short";

    expect(() => encryptOAuthToken("oauth-token")).toThrow(
      /AUTH_SECRET must be at least 32 characters/
    );
  });

  it("throws on empty plaintext", () => {
    expect(() => encryptOAuthToken("")).toThrow(/empty OAuth token/);
  });

  it("produces different ciphertexts for the same plaintext (fresh IV)", () => {
    const token = "gho_same_token_1234567890abcdef";
    const c1 = encryptOAuthToken(token);
    const c2 = encryptOAuthToken(token);
    expect(c1).not.toBe(c2);
    expect(decryptOAuthToken(c1)).toBe(token);
    expect(decryptOAuthToken(c2)).toBe(token);
  });

  it("throws on tampered ciphertext (GCM auth tag mismatch)", () => {
    const encrypted = encryptOAuthToken("gho_secret_value_abc123");
    const payload = encrypted.slice("v2:".length);
    const buf = Buffer.from(payload, "base64");
    buf[buf.length - 1] ^= 0xff;
    const tampered = `v2:${buf.toString("base64")}`;
    expect(() => decryptOAuthToken(tampered)).toThrow();
  });

  it("throws on payload that is too short to contain IV + auth tag", () => {
    const tooShort = `v2:${Buffer.from("tiny").toString("base64")}`;
    expect(() => decryptOAuthToken(tooShort)).toThrow(/Invalid encrypted OAuth token payload/);
  });
});

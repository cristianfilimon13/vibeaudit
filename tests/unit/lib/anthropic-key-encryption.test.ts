import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  decryptAnthropicKey,
  encryptAnthropicKey,
  maskAnthropicKey,
} from "@/lib/crypto/anthropic-key-encryption";

const TEST_KEY = "b".repeat(64);
const ORIGINAL_KEY = process.env.ANTHROPIC_KEY_ENCRYPTION_KEY;

describe("anthropic-key-encryption", () => {
  beforeEach(() => {
    process.env.ANTHROPIC_KEY_ENCRYPTION_KEY = TEST_KEY;
  });

  afterAll(() => {
    if (ORIGINAL_KEY === undefined) {
      delete process.env.ANTHROPIC_KEY_ENCRYPTION_KEY;
    } else {
      process.env.ANTHROPIC_KEY_ENCRYPTION_KEY = ORIGINAL_KEY;
    }
  });

  it("roundtrips an Anthropic key without storing plaintext", () => {
    const key = "sk-ant-api03-" + "x".repeat(32);
    const encrypted = encryptAnthropicKey(key);
    expect(encrypted).not.toContain(key);
    expect(decryptAnthropicKey(encrypted)).toBe(key);
  });

  it("uses a fresh IV for each encryption", () => {
    const key = "sk-ant-api03-" + "y".repeat(32);
    expect(encryptAnthropicKey(key)).not.toBe(encryptAnthropicKey(key));
  });

  it("masks by prefix and last four characters", () => {
    expect(maskAnthropicKey("sk-ant-api03-abcdefghijkl1234")).toBe(
      "sk-ant-...1234"
    );
  });

  it("requires a configured encryption key", () => {
    delete process.env.ANTHROPIC_KEY_ENCRYPTION_KEY;
    expect(() => encryptAnthropicKey("sk-ant-api03-secret")).toThrow(
      /ANTHROPIC_KEY_ENCRYPTION_KEY is not set/
    );
  });
});

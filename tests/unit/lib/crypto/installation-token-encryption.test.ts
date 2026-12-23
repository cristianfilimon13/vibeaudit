// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  decryptInstallationToken,
  encryptInstallationToken,
} from "@/lib/crypto/installation-token-encryption";
import {
  decryptInstanceSecret,
  encryptInstanceSecret,
} from "@/lib/crypto/instance-secret-encryption";

const TEST_AUTH_SECRET = "installation-token-test-secret-of-32-chars";
const OTHER_AUTH_SECRET = "another-installation-token-secret-32-chars";
const ORIGINAL_AUTH_SECRET = process.env.AUTH_SECRET;
const TOKEN = "ghs_installationTokenValue1234567890";

describe("installation-token-encryption", () => {
  beforeEach(() => {
    process.env.AUTH_SECRET = TEST_AUTH_SECRET;
  });

  afterEach(() => {
    if (ORIGINAL_AUTH_SECRET === undefined) {
      delete process.env.AUTH_SECRET;
    } else {
      process.env.AUTH_SECRET = ORIGINAL_AUTH_SECRET;
    }
  });

  it("round-trips a token without storing it in clear", () => {
    const stored = encryptInstallationToken(TOKEN);

    expect(stored).not.toContain(TOKEN);
    expect(stored).not.toContain("ghs_");
    expect(decryptInstallationToken(stored)).toBe(TOKEN);
  });

  it("uses a fresh IV for every encryption", () => {
    const first = encryptInstallationToken(TOKEN);
    const second = encryptInstallationToken(TOKEN);

    expect(first).not.toBe(second);
    expect(decryptInstallationToken(first)).toBe(TOKEN);
    expect(decryptInstallationToken(second)).toBe(TOKEN);
  });

  it("refuses a value written under another AUTH_SECRET", () => {
    const stored = encryptInstallationToken(TOKEN);
    process.env.AUTH_SECRET = OTHER_AUTH_SECRET;

    expect(() => decryptInstallationToken(stored)).toThrow();
  });

  it("derives a key that differs from the instance-secret key", () => {
    const token = encryptInstallationToken(TOKEN);
    const instanceSecret = encryptInstanceSecret(TOKEN);

    expect(() => decryptInstanceSecret(token)).toThrow();
    expect(() => decryptInstallationToken(instanceSecret)).toThrow();
  });

  it.each([
    ["a cleartext token", TOKEN],
    ["an empty value", ""],
    ["a payload too short for the IV and the tag", `v1:${Buffer.from("tiny").toString("base64")}`],
  ])("refuses %s without naming it", (_label, stored) => {
    let thrown: unknown;
    try {
      decryptInstallationToken(stored);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    if (stored) expect((thrown as Error).message).not.toContain(stored);
  });

  it("refuses a tampered value", () => {
    const stored = encryptInstallationToken(TOKEN);
    const payload = Buffer.from(stored.slice("v1:".length), "base64");
    payload[payload.length - 1] ^= 0xff;

    expect(() => decryptInstallationToken(`v1:${payload.toString("base64")}`)).toThrow();
  });

  it("requires a configured AUTH_SECRET of 32 characters or more", () => {
    delete process.env.AUTH_SECRET;
    expect(() => encryptInstallationToken(TOKEN)).toThrow(/AUTH_SECRET is not set/);

    process.env.AUTH_SECRET = "short";
    expect(() => encryptInstallationToken(TOKEN)).toThrow(
      /AUTH_SECRET must be at least 32 characters/
    );
  });

  it("refuses an empty token", () => {
    expect(() => encryptInstallationToken("")).toThrow(/empty installation token/);
  });
});

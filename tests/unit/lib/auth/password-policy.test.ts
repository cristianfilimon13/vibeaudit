import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_LENGTH,
  passwordPolicyError,
  passwordSchema,
} from "@/lib/auth/password-policy";

const TOO_SHORT = "Password must be at least 8 characters.";
const TOO_LONG =
  "Password must be at most 72 bytes (72 plain ASCII characters, fewer with accents or emoji).";

describe("password policy", () => {
  it("sets the minimum at 8 characters and the maximum at bcrypt's 72-byte input limit", () => {
    expect(MIN_PASSWORD_LENGTH).toBe(8);
    expect(MAX_PASSWORD_BYTES).toBe(72);
  });

  // "é" is two bytes in UTF-8: 36 of them fill the 72 bytes in 36 characters.
  it.each([
    ["7 characters", "x".repeat(7), TOO_SHORT],
    ["8 characters", "x".repeat(8), null],
    ["72 ASCII bytes", "x".repeat(72), null],
    ["73 ASCII bytes", "x".repeat(73), TOO_LONG],
    ["36 × é (72 bytes)", "é".repeat(36), null],
    ["37 × é (74 bytes)", "é".repeat(37), TOO_LONG],
    ["36 × é and one ASCII character (73 bytes)", `${"é".repeat(36)}x`, TOO_LONG],
    // An emoji is one character but two UTF-16 code units: the minimum counts
    // characters, not code units.
    ["4 emoji (8 code units)", "🔒".repeat(4), TOO_SHORT],
    ["7 emoji", "🔒".repeat(7), TOO_SHORT],
    ["8 emoji (32 bytes)", "🔒".repeat(8), null],
  ])("%s", (_label, password, expected) => {
    expect(passwordPolicyError(password)).toBe(expected);
  });

  // The register route reads up to 64 KB of JSON before this rule runs. A
  // password far past the limit is refused on its length alone, before the
  // rule splits it into characters or encodes it.
  it("refuses a very long password without splitting it into characters", () => {
    const iterate = vi.spyOn(String.prototype, Symbol.iterator);
    try {
      const error = passwordPolicyError("x".repeat(1_000_000));
      const calls = iterate.mock.calls.length;

      expect(error).toBe(TOO_LONG);
      expect(calls).toBe(0);
    } finally {
      iterate.mockRestore();
    }
  });

  it("puts the rule's message on the schema issue", () => {
    const parsed = passwordSchema.safeParse(`${"é".repeat(36)}x`);

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([TOO_LONG]);
  });

  it("accepts a password of exactly 72 bytes through the schema", () => {
    expect(passwordSchema.safeParse("é".repeat(36))).toEqual({
      success: true,
      data: "é".repeat(36),
    });
  });

  it("refuses a value that is not a string", () => {
    expect(passwordSchema.safeParse(12345678).success).toBe(false);
  });

  // The register form imports the rule in the browser.
  it("imports nothing but zod, so the browser can load it", () => {
    const source = readFileSync(
      join(process.cwd(), "src/lib/auth/password-policy.ts"),
      "utf8"
    );
    // Every way to load a module: `from "x"`, `import "x"`, `import("x")`,
    // `require("x")`, with either quote.
    const specifiers = [
      ...source.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/g),
    ].map((match) => match[1]);

    expect(specifiers).toEqual(["zod"]);
  });
});

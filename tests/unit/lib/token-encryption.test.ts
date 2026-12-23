import { describe, it, expect, beforeEach, afterAll } from "vitest";
import {
  credentialPrefixForLog,
  decryptToken,
  encryptToken,
  maskToken,
} from "@/lib/crypto/token-encryption";

const TEST_KEY = "a".repeat(64);
const ORIGINAL_KEY = process.env.GITHUB_TOKEN_ENCRYPTION_KEY;

describe("token-encryption", () => {
  beforeEach(() => {
    process.env.GITHUB_TOKEN_ENCRYPTION_KEY = TEST_KEY;
  });

  afterAll(() => {
    if (ORIGINAL_KEY === undefined) {
      delete process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
    } else {
      process.env.GITHUB_TOKEN_ENCRYPTION_KEY = ORIGINAL_KEY;
    }
  });

  describe("encryptToken / decryptToken", () => {
    it("roundtrips a PAT correctly", () => {
      const pat = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
      const encrypted = encryptToken(pat);
      expect(encrypted).not.toContain(pat);
      expect(decryptToken(encrypted)).toBe(pat);
    });

    it("produces different ciphertexts for the same plaintext (fresh IV)", () => {
      const pat = "ghp_same_token_here_1234567890abcdef";
      const c1 = encryptToken(pat);
      const c2 = encryptToken(pat);
      expect(c1).not.toBe(c2);
      expect(decryptToken(c1)).toBe(pat);
      expect(decryptToken(c2)).toBe(pat);
    });

    it("rejects tampered ciphertext", () => {
      const pat = "ghp_original_secret_value_1234567890";
      const encrypted = encryptToken(pat);
      const buf = Buffer.from(encrypted, "base64");
      buf[buf.length - 1] ^= 0xff;
      const tampered = buf.toString("base64");
      expect(() => decryptToken(tampered)).toThrow();
    });

    it("throws on empty plaintext", () => {
      expect(() => encryptToken("")).toThrow(/empty token/);
    });

    it("throws when GITHUB_TOKEN_ENCRYPTION_KEY is missing", () => {
      delete process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
      expect(() => encryptToken("ghp_xxx")).toThrow(
        /GITHUB_TOKEN_ENCRYPTION_KEY is not set/
      );
    });

    it("throws when key is wrong length", () => {
      process.env.GITHUB_TOKEN_ENCRYPTION_KEY = "short";
      expect(() => encryptToken("ghp_xxx")).toThrow(
        /64 hex characters/
      );
    });
  });

  describe("maskToken", () => {
    it("masks a classic ghp_ token", () => {
      const masked = maskToken("ghp_abcdefghijklmnop1234");
      expect(masked).toBe("ghp_...1234");
    });

    it("masks a fine-grained github_pat_ token", () => {
      const masked = maskToken("github_pat_AAAABBBBCCCCDDDD9999");
      expect(masked).toBe("github_pat_...9999");
    });

    it("returns **** for short or empty input", () => {
      expect(maskToken("")).toBe("****");
      expect(maskToken("abc")).toBe("****");
    });

    it("masks an unknown-prefix token with first 3 chars", () => {
      const masked = maskToken("xyzabcdefghij1234");
      expect(masked).toBe("xyz_...1234");
    });

    it.each([["gho_"], ["ghu_"], ["ghs_"], ["ghr_"]])(
      "keeps the %s prefix and the last 4 characters for Settings",
      (prefix) => {
        expect(maskToken(`${prefix}abcdefghijklmnopwxyz`)).toBe(`${prefix}...wxyz`);
      }
    );
  });

  describe("credentialPrefixForLog", () => {
    it("gives the prefix of an installation token", () => {
      expect(credentialPrefixForLog("ghs_abcd1234efgh5678wxyz")).toBe("ghs_");
    });

    it.each([
      ["github_pat_11ABCDEFG0_abcdwxyz", "github_pat_"],
      ["ghp_abcdefghijklmnopwxyz", "ghp_"],
      ["gho_abcdefghijklmnopwxyz", "gho_"],
      ["ghu_abcdefghijklmnopwxyz", "ghu_"],
      ["ghr_abcdefghijklmnopwxyz", "ghr_"],
    ])("gives %s → %s", (value, prefix) => {
      expect(credentialPrefixForLog(value)).toBe(prefix);
    });

    it.each([["xyzabcdefghij1234"], ["sk-ant-abcdwxyz"], [""], ["ghx_abcdwxyz"]])(
      "gives unknown for %s",
      (value) => {
        expect(credentialPrefixForLog(value)).toBe("unknown");
      }
    );

    it("never returns the end of the value", () => {
      expect(credentialPrefixForLog("ghp_abcdefghijklmnopwxyz")).not.toContain("wxyz");
      expect(credentialPrefixForLog("xyzabcdefghijwxyz")).not.toContain("wxyz");
    });
  });
});

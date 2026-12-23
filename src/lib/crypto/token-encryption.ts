import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { githubTokenPrefix } from "@/lib/audit/secret-redaction";

const ALGO = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function getKey(): Buffer {
  const hex = process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
  if (!hex) {
    throw new Error(
      "GITHUB_TOKEN_ENCRYPTION_KEY is not set. Configure it before using GitHub integration."
    );
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      "GITHUB_TOKEN_ENCRYPTION_KEY must be 64 hex characters (32 bytes)"
    );
  }
  return Buffer.from(hex, "hex");
}

export function encryptToken(plaintext: string): string {
  if (!plaintext) throw new Error("Cannot encrypt empty token");
  const key = getKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, authTag]).toString("base64");
}

export function decryptToken(payload: string): string {
  const key = getKey();
  const buf = Buffer.from(payload, "base64");
  if (buf.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("Invalid encrypted token payload");
  }
  const iv = buf.subarray(0, IV_LENGTH);
  const authTag = buf.subarray(buf.length - AUTH_TAG_LENGTH);
  const ciphertext = buf.subarray(IV_LENGTH, buf.length - AUTH_TAG_LENGTH);

  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

/**
 * The Settings form of a token: its prefix and its last 4 characters, so the
 * user can tell which token is stored. Never a log field: logs get
 * `credentialPrefixForLog`.
 */
export function maskToken(plaintext: string): string {
  if (!plaintext || plaintext.length < 8) return "****";
  const prefix = githubTokenPrefix(plaintext) ?? `${plaintext.slice(0, 3)}_`;
  const last4 = plaintext.slice(-4);
  return `${prefix}...${last4}`;
}

/**
 * The log form of a credential: its known GitHub prefix, or `unknown`. No
 * character of the secret part, so a log line names the kind of credential and
 * nothing that helps guess or match the value.
 */
export function credentialPrefixForLog(value: string): string {
  return githubTokenPrefix(value) ?? "unknown";
}

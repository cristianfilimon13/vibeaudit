import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "crypto";

// GitHub App installation tokens the app client caches in Redis
// (src/lib/github/app-client.ts). Same construction as the instance secrets
// (src/lib/crypto/instance-secret-encryption.ts): AES-256-GCM under a key that
// HKDF derives from AUTH_SECRET. The HKDF salt and info differ, so the keys never
// match. Rotating AUTH_SECRET makes every cached token unreadable; the client
// reads that as a cache miss and asks GitHub for a new token.
const ALGO = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const VERSION_PREFIX = "v1:";
const HKDF_SALT = "vibeaudit-installation-token";
const HKDF_INFO = "installation-token-cache";
const MIN_AUTH_SECRET_LENGTH = 32;

function getKey(): Buffer {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error("AUTH_SECRET is not set. Configure it before caching installation tokens.");
  }
  if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    throw new Error(
      `AUTH_SECRET must be at least ${MIN_AUTH_SECRET_LENGTH} characters to derive the installation-token key.`
    );
  }
  return Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, HKDF_INFO, KEY_LENGTH));
}

export function encryptInstallationToken(plaintext: string): string {
  if (!plaintext) throw new Error("Cannot encrypt an empty installation token");
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGO, getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${VERSION_PREFIX}${Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString("base64")}`;
}

export function decryptInstallationToken(stored: string): string {
  if (!stored.startsWith(VERSION_PREFIX)) {
    throw new Error("Unknown installation token format");
  }
  const buf = Buffer.from(stored.slice(VERSION_PREFIX.length), "base64");
  if (buf.length <= IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("Invalid installation token payload");
  }
  const iv = buf.subarray(0, IV_LENGTH);
  const authTag = buf.subarray(buf.length - AUTH_TAG_LENGTH);
  const ciphertext = buf.subarray(IV_LENGTH, buf.length - AUTH_TAG_LENGTH);
  const decipher = createDecipheriv(ALGO, getKey(), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

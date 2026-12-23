import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "crypto";

// Secrets the super-admin saves for the whole instance from Settings (today:
// the Resend API key). The AES key derives from AUTH_SECRET, like the OAuth
// tokens (src/lib/crypto/oauth-token-encryption.ts), so the feature needs no new
// env var. The HKDF salt and info differ, so the two keys never match.
// Rotating AUTH_SECRET makes every saved secret unreadable: the Email card says
// so and asks for the key again.
const ALGO = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const VERSION_PREFIX = "v1:";
const HKDF_SALT = "vibeaudit-instance-secret";
const HKDF_INFO = "instance-secret-encryption";
const MIN_AUTH_SECRET_LENGTH = 32;

function getKey(): Buffer {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error("AUTH_SECRET is not set. Configure it before saving instance secrets.");
  }
  if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    throw new Error(
      `AUTH_SECRET must be at least ${MIN_AUTH_SECRET_LENGTH} characters to derive the instance-secret key.`
    );
  }
  return Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, HKDF_INFO, KEY_LENGTH));
}

export function encryptInstanceSecret(plaintext: string): string {
  if (!plaintext) throw new Error("Cannot encrypt an empty instance secret");
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGO, getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${VERSION_PREFIX}${Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString("base64")}`;
}

export function decryptInstanceSecret(stored: string): string {
  if (!stored.startsWith(VERSION_PREFIX)) {
    throw new Error("Unknown instance secret format");
  }
  const buf = Buffer.from(stored.slice(VERSION_PREFIX.length), "base64");
  if (buf.length <= IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("Invalid instance secret payload");
  }
  const iv = buf.subarray(0, IV_LENGTH);
  const authTag = buf.subarray(buf.length - AUTH_TAG_LENGTH);
  const ciphertext = buf.subarray(IV_LENGTH, buf.length - AUTH_TAG_LENGTH);
  const decipher = createDecipheriv(ALGO, getKey(), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

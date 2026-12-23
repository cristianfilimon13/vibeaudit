import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "crypto";

const ALGO = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;

// Stored OAuth tokens have one format: "v2:" + AES-256-GCM, under a key that
// HKDF derives from AUTH_SECRET (the NextAuth v5 session secret). Rotating
// AUTH_SECRET invalidates every stored token and forces a re-login. A value
// without the "v2:" prefix is refused, never passed through.
const VERSION_PREFIX = "v2:";

const HKDF_SALT = "vibeaudit-oauth";
const HKDF_INFO = "oauth-token-encryption";

/**
 * Derive the AES-256 key from AUTH_SECRET via HKDF-SHA256. Coupling token
 * validity to the session secret is intentional (resolved decision): one secret
 * to rotate, at the cost of forcing re-login on rotation.
 */
// AUTH_SECRET derives the AES key protecting OAuth tokens at rest. HKDF accepts
// any input, but a short secret means low entropy in the derived key — so we
// require a sane minimum here, at the crypto boundary, rather than weakening the
// global env contract that the rest of the app (and its tests) rely on.
const MIN_AUTH_SECRET_LENGTH = 32;

function getKey(): Buffer {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error(
      "AUTH_SECRET is not set. Configure it before using OAuth providers."
    );
  }
  if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    throw new Error(
      `AUTH_SECRET must be at least ${MIN_AUTH_SECRET_LENGTH} characters to derive the OAuth token-encryption key.`
    );
  }
  return Buffer.from(
    hkdfSync("sha256", secret, HKDF_SALT, HKDF_INFO, KEY_LENGTH)
  );
}

function encryptWith(key: Buffer, plaintext: string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString("base64");
}

function decryptWith(key: Buffer, payload: string): string {
  const buf = Buffer.from(payload, "base64");
  if (buf.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("Invalid encrypted OAuth token payload");
  }

  const iv = buf.subarray(0, IV_LENGTH);
  const authTag = buf.subarray(buf.length - AUTH_TAG_LENGTH);
  const ciphertext = buf.subarray(IV_LENGTH, buf.length - AUTH_TAG_LENGTH);

  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
    "utf8"
  );
}

export function encryptOAuthToken(plaintext: string): string {
  if (!plaintext) throw new Error("Cannot encrypt empty OAuth token");
  return `${VERSION_PREFIX}${encryptWith(getKey(), plaintext)}`;
}

export function decryptOAuthToken(stored: string): string {
  if (!stored.startsWith(VERSION_PREFIX)) {
    throw new Error("Unsupported OAuth token format: only v2: tokens can be decrypted");
  }
  return decryptWith(getKey(), stored.slice(VERSION_PREFIX.length));
}

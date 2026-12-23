import { z } from "zod";

// The one password rule, for POST /api/auth/register, the register form and
// the CLI reset (scripts/set-password.ts). The form loads this file in the
// browser, so it imports nothing from Node.
//
// The maximum is bcrypt's input limit: it reads only the first 72 bytes, so a
// longer password would be stored cut, and the bytes after 72 would never be
// checked at sign-in.
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_BYTES = 72;

// The message for a password that breaks the rule, or null when it passes.
// The minimum counts characters (code points): `password.length` counts UTF-16
// code units, and an emoji is two of them. The maximum counts UTF-8 bytes, the
// input bcrypt hashes: an accented letter is two bytes, an emoji four.
export function passwordPolicyError(password: string): string | null {
  // Every UTF-16 code unit is at least one UTF-8 byte, so a string with more
  // code units than the byte limit is too long. This check costs nothing: a
  // huge value is refused before it is split or encoded.
  if (password.length > MAX_PASSWORD_BYTES) {
    return tooLongMessage();
  }
  if ([...password].length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES) {
    return tooLongMessage();
  }
  return null;
}

function tooLongMessage(): string {
  return `Password must be at most ${MAX_PASSWORD_BYTES} bytes (${MAX_PASSWORD_BYTES} plain ASCII characters, fewer with accents or emoji).`;
}

export const passwordSchema = z.string().superRefine((password, ctx) => {
  const message = passwordPolicyError(password);
  if (message) {
    ctx.addIssue({ code: "custom", message });
  }
});

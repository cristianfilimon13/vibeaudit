// What the settings page and the Email card know about the instance email.
// Pure: no database and no env reads, so the client card can import the types.
// The server side is src/lib/notifications/email-config.ts.

/** Where the Resend key in use comes from. */
export type EmailKeySource = "settings" | "env";

/** What the super-admin's Email card shows. It never carries the key itself. */
export interface EmailSetup {
  /** `null` while no key exists: email is off. */
  source: EmailKeySource | null;
  /** The key in use, masked (`re_...abcd`). */
  maskedKey: string | null;
  /** The sender in use, or the env default while email is off. */
  sender: string;
  senderIsPlaceholder: boolean;
  /** The env file sets RESEND_API_KEY too. A key saved in Settings wins. */
  envKeySet: boolean;
  /** A key is saved in Settings, but AUTH_SECRET no longer decrypts it. */
  savedKeyUnreadable: boolean;
}

const ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const NAMED_ADDRESS = /^[^<>]*<([^<>]+)>$/;

function senderAddress(sender: string): string {
  const trimmed = sender.trim();
  return (NAMED_ADDRESS.exec(trimmed)?.[1] ?? trimmed).trim();
}

/** `audits@acme.dev` or `VibeAudit <audits@acme.dev>`: the two forms Resend takes. */
export function isValidSender(sender: string): boolean {
  return ADDRESS.test(senderAddress(sender));
}

/**
 * True when the sender sits on example.com, the domain of the `EMAIL_FROM`
 * default. Resend cannot verify it, so it rejects every send from it.
 */
export function isPlaceholderSender(sender: string): boolean {
  const address = senderAddress(sender);
  const domain = address.slice(address.lastIndexOf("@") + 1).trim().toLowerCase();
  return domain === "example.com" || domain.endsWith(".example.com");
}

/** `re_...abcd`: enough to tell which key is in use, never enough to use it. */
export function maskResendKey(apiKey: string): string {
  if (apiKey.length < 8) return "****";
  return `${apiKey.slice(0, 3)}...${apiKey.slice(-4)}`;
}

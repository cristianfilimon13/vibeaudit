export const LAST_SIGNIN_PROVIDER_COOKIE = "vibeaudit.last-signin-provider";

export const LAST_SIGNIN_PROVIDERS = ["credentials", "github"] as const;

export type LastSigninProvider = (typeof LAST_SIGNIN_PROVIDERS)[number];

export interface CookieWriter {
  set: (options: {
    name: string;
    value: string;
    httpOnly: boolean;
    sameSite: "lax";
    maxAge: number;
    path: string;
    secure: boolean;
  }) => void;
}

export interface CookieReader {
  get: (name: string) => { value?: string } | undefined;
}

const COOKIE_MAX_AGE_SECONDS = 180 * 24 * 60 * 60;

export function normalizeLastSigninProvider(
  provider: string | null | undefined
): LastSigninProvider | null {
  return LAST_SIGNIN_PROVIDERS.includes(provider as LastSigninProvider)
    ? (provider as LastSigninProvider)
    : null;
}

export function setLastSigninProviderCookie(
  cookieStore: CookieWriter,
  provider: string | null | undefined
) {
  const normalized = normalizeLastSigninProvider(provider);
  if (!normalized) return;

  cookieStore.set({
    name: LAST_SIGNIN_PROVIDER_COOKIE,
    value: normalized,
    // Intentional: the login page reads this client-side to show the
    // "last used" provider hint. It is NOT a credential — only an allowlisted
    // provider name (see normalizeLastSigninProvider above), so its readability
    // by JS is acceptable. Do not store anything sensitive in this cookie.
    httpOnly: false,
    sameSite: "lax",
    maxAge: COOKIE_MAX_AGE_SECONDS,
    path: "/",
    secure: process.env.NODE_ENV === "production",
  });
}

export function readLastSigninProvider(
  cookieStore: CookieReader
): LastSigninProvider | null {
  return normalizeLastSigninProvider(
    cookieStore.get(LAST_SIGNIN_PROVIDER_COOKIE)?.value
  );
}

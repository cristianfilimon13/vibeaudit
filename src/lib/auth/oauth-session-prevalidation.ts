import { NextRequest } from "next/server";
import { decode, type JWT } from "next-auth/jwt";

import authConfig from "@/lib/auth.config";
import { prisma } from "@/lib/prisma";

// The session cookie of an Auth.js callback, checked against the user row
// before NextAuth runs. NextAuth decodes that cookie by itself on a callback
// and links a new OAuth identity to its user when the row exists, with no
// session version check. The route wrapper calls this module first: a valid
// cookie becomes the request's linking session, a revoked one is stripped
// from the request, so NextAuth sees nobody signed in.
//
// The cookie set mirrors Auth.js's SessionStore: every cookie whose name
// starts with the session cookie name and has a value, joined in the order of
// the chunk suffix. A chunk this module skipped would still reach NextAuth.

export type RevokedSessionReason =
  | "undecodable"
  | "no_version"
  | "user_missing"
  | "version_changed";

export type SessionCookieCheck =
  | { kind: "none" }
  | { kind: "valid"; userId: string; sessionVersion: number; cookieNames: string[] }
  | { kind: "revoked"; reason: RevokedSessionReason; cookieNames: string[] };

const CALLBACK_PATH_PREFIX = "/api/auth/callback/";

export function isAuthCallbackPath(pathname: string): boolean {
  return pathname.startsWith(CALLBACK_PATH_PREFIX);
}

// The password sign-in. It links no account to the signed-in user.
export function isCredentialsCallbackPath(pathname: string): boolean {
  return pathname === `${CALLBACK_PATH_PREFIX}credentials`;
}

function sessionCookieName(): string {
  return authConfig.cookies.sessionToken.name;
}

function isSessionCookie(name: string): boolean {
  return name.startsWith(sessionCookieName());
}

// The cookie parser trims spaces and tabs only, not every whitespace.
function trimSpacesAndTabs(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

// Same as the cookie parser Auth.js uses: a value is URI-decoded only when it
// holds a `%`, and kept as written when it does not decode.
function decodeCookieValue(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type CookiePair = { name: string; value: string; segment: string };

function cookiePairs(header: string): CookiePair[] {
  const pairs: CookiePair[] = [];
  for (const segment of header.split(";")) {
    const separator = segment.indexOf("=");
    if (separator === -1) continue;
    pairs.push({
      name: trimSpacesAndTabs(segment.slice(0, separator)),
      value: decodeCookieValue(trimSpacesAndTabs(segment.slice(separator + 1))),
      segment,
    });
  }
  return pairs;
}

function chunkSuffix(name: string): number {
  return parseInt(name.split(".").pop() || "0");
}

// The session token as Auth.js reads it: the first value of each name, the
// names sorted by chunk suffix, the values joined.
function sessionToken(pairs: CookiePair[]): string {
  const chunks = new Map<string, string>();
  for (const { name, value } of pairs) {
    if (chunks.has(name)) continue;
    chunks.set(name, value);
  }
  return [...chunks]
    .filter(([name, value]) => isSessionCookie(name) && value !== "")
    .sort(([a], [b]) => chunkSuffix(a) - chunkSuffix(b))
    .map(([, value]) => value)
    .join("");
}

async function decodeSessionToken(token: string): Promise<JWT | null> {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error("AUTH_SECRET is not set: the session cookie cannot be checked");
  }
  try {
    return await decode({ token, secret, salt: sessionCookieName() });
  } catch {
    // jose throws on a token that is not ours, expired or tampered with:
    // the caller strips it, the same as a revoked one.
    return null;
  }
}

// A database error is not caught: the route wrapper stops the callback.
export async function prevalidateSessionCookie(
  cookieHeader: string | null
): Promise<SessionCookieCheck> {
  const pairs = cookiePairs(cookieHeader ?? "");
  const token = sessionToken(pairs);
  if (token === "") return { kind: "none" };

  const cookieNames = [
    ...new Set(pairs.filter(({ name }) => isSessionCookie(name)).map(({ name }) => name)),
  ];
  const revoked = (reason: RevokedSessionReason): SessionCookieCheck => ({
    kind: "revoked",
    reason,
    cookieNames,
  });

  const decoded = await decodeSessionToken(token);
  if (!decoded) return revoked("undecodable");
  const userId = decoded.sub;
  if (typeof userId !== "string" || userId === "") return revoked("user_missing");
  const sessionVersion = decoded.sessionVersion;
  if (typeof sessionVersion !== "number") return revoked("no_version");

  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { sessionVersion: true },
  });
  if (!row) return revoked("user_missing");
  if (row.sessionVersion !== sessionVersion) return revoked("version_changed");
  return { kind: "valid", userId, sessionVersion, cookieNames };
}

// The request without its session cookies; the state, PKCE, CSRF and
// callback-url cookies stay. Every pair whose name the session set would
// match goes, empty or not.
export function withoutSessionCookies(request: NextRequest): NextRequest {
  const headers = new Headers(request.headers);
  const kept = cookiePairs(request.headers.get("cookie") ?? "")
    .filter(({ name }) => !isSessionCookie(name))
    .map(({ segment }) => segment.trim())
    .join("; ");
  if (kept === "") headers.delete("cookie");
  else headers.set("cookie", kept);
  return new NextRequest(request, { headers });
}

function setCookieName(setCookie: string): string {
  const pair = setCookie.split(";")[0] ?? "";
  const separator = pair.indexOf("=");
  return trimSpacesAndTabs(separator === -1 ? pair : pair.slice(0, separator));
}

// The browser ignores a Set-Cookie for a `__Secure-` or `__Host-` name that
// has no Secure attribute, so the deletion of such a name needs Secure too.
function hasSecurePrefix(name: string): boolean {
  return name.startsWith("__Secure-") || name.startsWith("__Host-");
}

// Set-Cookie headers that clear the stripped cookies in the browser, except
// the names the response sets already (a new session, or Auth.js's own
// clearing).
export function sessionCookieDeletions(
  cookieNames: string[],
  responseSetCookies: string[]
): string[] {
  const alreadySet = new Set(responseSetCookies.map(setCookieName));
  return cookieNames
    .filter((name) => !alreadySet.has(name))
    .map((name) =>
      hasSecurePrefix(name)
        ? `${name}=; Max-Age=0; Path=/; Secure`
        : `${name}=; Max-Age=0; Path=/`
    );
}

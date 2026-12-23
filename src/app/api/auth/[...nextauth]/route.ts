import type { NextRequest } from "next/server";

import { handlers } from "@/lib/auth";
import {
  getOAuthRefusal,
  runWithOAuthBootstrapContext,
  setLinkingSession,
} from "@/lib/auth/oauth-bootstrap-context";
import {
  isAuthCallbackPath,
  isCredentialsCallbackPath,
  prevalidateSessionCookie,
  sessionCookieDeletions,
  withoutSessionCookies,
  type SessionCookieCheck,
} from "@/lib/auth/oauth-session-prevalidation";
import { runtimeInstanceOrigin } from "@/lib/instance-origin";
import { log } from "@/lib/logger";

type AuthHandler = (request: NextRequest) => Promise<Response>;

const ERROR_PAGE = "/auth/error";

// The answer when the session check fails. The login form's signIn posts with
// `X-Auth-Return-Redirect` and reads JSON `{ url }`, not a redirect: Auth.js
// answers that request the same way. Its `url` must be absolute, on the
// instance URL Auth.js builds its own URLs from.
function prevalidationFailure(request: NextRequest): Response {
  if (request.headers.has("X-Auth-Return-Redirect")) {
    const origin = runtimeInstanceOrigin() ?? request.nextUrl.origin;
    return Response.json({ url: `${origin}${ERROR_PAGE}?error=Configuration` });
  }
  return new Response(null, { status: 302, headers: { Location: ERROR_PAGE } });
}

// Every NextAuth request runs in its own bootstrap context, so the
// `signIn` callback can hand the OAuth account to the adapter's `createUser`.
// When the adapter refused the account (registration closed, decided under the
// lock; a second GitHub identity for the same user; a session that closed
// before the link), NextAuth only knows it as a generic callback error. Send
// the user to the page that says why instead.
//
// A callback first checks the session cookie against the user row. On an OAuth
// callback, a valid cookie becomes the linking session; a password sign-in
// links nothing, so its token keeps the version authorize read with the hash
// it checked. A revoked cookie is stripped from the
// request, so NextAuth handles the callback as if nobody were signed in, and
// the response clears it in the browser. A failed check stops the callback.
// A link refused because the session closed after the check clears the
// cookie too.
async function withOAuthBootstrap(
  handler: AuthHandler,
  request: NextRequest
): Promise<Response> {
  return runWithOAuthBootstrapContext(async () => {
    let forwarded = request;
    let strippedCookies: string[] = [];
    let linkingCookies: string[] = [];

    if (isAuthCallbackPath(request.nextUrl.pathname)) {
      let check: SessionCookieCheck;
      try {
        check = await prevalidateSessionCookie(request.headers.get("cookie"));
      } catch (error) {
        log.error("oauth_session_prevalidation_failed", {
          errorName: error instanceof Error ? error.name : typeof error,
          error: error instanceof Error ? error.message : String(error),
        });
        return prevalidationFailure(request);
      }

      if (check.kind === "valid") {
        if (!isCredentialsCallbackPath(request.nextUrl.pathname)) {
          setLinkingSession({ userId: check.userId, sessionVersion: check.sessionVersion });
          linkingCookies = check.cookieNames;
        }
      } else if (check.kind === "revoked") {
        log.auth("oauth_revoked_session_stripped", { reason: check.reason });
        forwarded = withoutSessionCookies(request);
        strippedCookies = check.cookieNames;
      }
    }

    const response = await handler(forwarded);
    const setCookies = response.headers.getSetCookie();
    const deletions = sessionCookieDeletions(strippedCookies, setCookies);
    const refusal = getOAuthRefusal();

    if (refusal) {
      // Relative Location: the browser resolves it against the public URL it
      // called, which stays right behind a reverse proxy.
      const headers = new Headers({ Location: `${ERROR_PAGE}?reason=${refusal}` });
      const cleared =
        refusal === "session_revoked"
          ? sessionCookieDeletions(linkingCookies, setCookies)
          : deletions;
      for (const cookie of [...setCookies, ...cleared]) {
        headers.append("Set-Cookie", cookie);
      }
      return new Response(null, { status: 302, headers });
    }

    if (deletions.length === 0) return response;
    const headers = new Headers(response.headers);
    for (const cookie of deletions) headers.append("Set-Cookie", cookie);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  });
}

export function GET(request: NextRequest): Promise<Response> {
  return withOAuthBootstrap(handlers.GET, request);
}

export function POST(request: NextRequest): Promise<Response> {
  return withOAuthBootstrap(handlers.POST, request);
}

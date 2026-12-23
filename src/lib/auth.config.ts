import type { NextAuthConfig } from "next-auth";
import { UserRole } from "@/generated/prisma";
import { sessionCookieNames } from "@/lib/auth/cookie-names";

// Cookie names follow the instance's public URL: AUTH_URL (which Auth.js also
// pins its request URL to), else NEXT_PUBLIC_APP_URL. An empty value counts as
// unset, as in env.ts. Read at module scope, so directly rather than through
// validateEnv() (see the note in src/lib/env.ts).
const cookieNames = sessionCookieNames(
  process.env.AUTH_URL || process.env.NEXT_PUBLIC_APP_URL
);

export default {
  pages: {
    signIn: "/auth/login",
    error: "/auth/error",
  },
  trustHost: true,
  session: {
    strategy: "jwt",
    maxAge: 30 * 24 * 60 * 60, // 30 days
  },
  // No gate callback here: src/proxy.ts is the only gate, and it names the
  // public paths with src/lib/public-surfaces.ts.
  callbacks: {
    jwt({ token, user }) {
      if (user) {
        token.id = user.id!;
        token.role = user.role ?? UserRole.USER;
        token.isSuperAdmin = user.isSuperAdmin ?? false;
      }
      return token;
    },
    session({ session, token }) {
      if (token) {
        session.user.id = token.id as string;
        session.user.role = token.role as UserRole;
        session.user.isSuperAdmin = (token.isSuperAdmin as boolean | undefined) ?? false;
      }
      return session;
    },
  },
  // Pin Secure to the same URL as the names: the `__Secure-` / `__Host-`
  // prefixes are rejected by the browser on a cookie without Secure.
  useSecureCookies: cookieNames.secure,
  cookies: {
    sessionToken: { name: cookieNames.sessionToken },
    csrfToken: { name: cookieNames.csrfToken },
    callbackUrl: { name: cookieNames.callbackUrl },
    // Auth.js keeps its default options (Path=/, 15-minute maxAge on PKCE and
    // state); only the name changes.
    pkceCodeVerifier: { name: cookieNames.pkceCodeVerifier },
    state: { name: cookieNames.state },
    nonce: { name: cookieNames.nonce },
  },
  providers: [],
} satisfies NextAuthConfig;

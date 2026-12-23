import NextAuth, { type User } from "next-auth";
import { cookies } from "next/headers";
import { PrismaAdapter } from "@auth/prisma-adapter";
import type { Adapter } from "next-auth/adapters";
import GitHub from "next-auth/providers/github";
import Credentials from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import authConfig from "@/lib/auth.config";
import { isSignupOpen } from "@/lib/auth/bootstrap-user";
import { encryptingAdapter } from "@/lib/auth/encrypting-adapter";
import { normalizeEmail } from "@/lib/auth/normalize-email";
import { clearLoginAttempts, countLoginAttempt } from "@/lib/auth/login-attempts";
import { setLastSigninProviderCookie } from "@/lib/auth/last-signin-cookie";
import {
  getLinkingSession,
  setPendingOAuthAccount,
} from "@/lib/auth/oauth-bootstrap-context";
import {
  revalidateSessionToken,
  type SessionUserRow,
} from "@/lib/auth/session-revalidation";
import { persistGithubSignInTokens } from "@/lib/github/user-token-store";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";

const githubConfigured =
  !!process.env.GITHUB_APP_CLIENT_ID && !!process.env.GITHUB_APP_CLIENT_SECRET;

// A bcrypt hash at cost 12, the cost of every stored password. authorize
// compares against it when it refuses before the stored hash (unknown email,
// no password, unverified), so that refusal costs the same time as a wrong
// password. The password behind it is random, was discarded, and does not
// matter: a match still refuses the sign-in.
const DUMMY_PASSWORD_HASH =
  "$2b$12$d0hlfF/k7zSXtWB9ZGMnk.RJxUHr7RinWceNaBLo/EaPaK9OxnQMW";

// Mirrors NextAuth's own branch in the OAuth callback: a session cookie whose
// user still exists makes the sign-in a link to that user, not a new account.
// The route wrapper checked that cookie against the user row before NextAuth
// ran and stripped it when revoked, so a linking session is the only signed-in
// user NextAuth can see. Null when nobody is signed in.
async function signedInUserId(): Promise<string | null> {
  return getLinkingSession()?.userId ?? null;
}

// The columns a session is checked against, read by primary key.
async function readSessionUser(id: string): Promise<SessionUserRow | null> {
  return prisma.user.findUnique({
    where: { id },
    select: { role: true, isSuperAdmin: true, sessionVersion: true },
  });
}

// The only place that picks the session version of a new token. A sign-in by
// the user of the linking session: the version of the session cookie the route
// checked, which linkAccount checked again under the row lock. Credentials:
// the version authorize read with the hash it checked. Other OAuth sign-ins:
// the version of the row the adapter returned. A later version is never
// adopted.
function signInSessionVersion(user: User): number {
  const linking = getLinkingSession();
  if (linking && linking.userId === user.id) return linking.sessionVersion;
  if (typeof user.sessionVersion !== "number") {
    log.auth("sign_in_refused", { userId: user.id, reason: "no_session_version" });
    throw new Error("The signed-in user carries no session version");
  }
  return user.sessionVersion;
}

// One GitHub identity per user. Called only for an identity that is not linked
// yet, so any GitHub Account the user has is another identity.
async function hasGithubAccount(userId: string): Promise<boolean> {
  const account = await prisma.account.findUnique({
    where: { userId_provider: { userId, provider: "github" } },
    select: { id: true },
  });
  return account !== null;
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  adapter: encryptingAdapter(PrismaAdapter(prisma) as Adapter),
  providers: [
    ...(githubConfigured
      ? [
          GitHub({
            clientId: process.env.GITHUB_APP_CLIENT_ID,
            clientSecret: process.env.GITHUB_APP_CLIENT_SECRET,
            allowDangerousEmailAccountLinking: false,
            authorization: {
              params: { scope: "read:user user:email" },
            },
          }),
        ]
      : []),
    Credentials({
      name: "credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (
          typeof credentials?.email !== "string" ||
          typeof credentials?.password !== "string"
        ) {
          log.auth("login-failed", {
            email:
              typeof credentials?.email === "string"
                ? credentials.email
                : undefined,
            reason: "invalid_input",
          });
          return null;
        }

        const email = normalizeEmail(credentials.email);

        try {
          await countLoginAttempt(email);
        } catch (error) {
          log.auth("login-failed", { email, reason: "too_many_attempts" });
          throw error;
        }

        const user = await prisma.user.findUnique({
          where: { email },
        });

        if (!user?.password || !user.emailVerified) {
          // Same bcrypt cost as a real account, so the response time does not
          // show whether the email exists. The result is never read.
          await bcrypt.compare(credentials.password, DUMMY_PASSWORD_HASH);
          log.auth("login-failed", { email, reason: "no_user_or_unverified" });
          return null;
        }

        const isValid = await bcrypt.compare(
          credentials.password,
          user.password
        );

        if (!isValid) {
          log.auth("login-failed", { email, reason: "bad_password" });
          return null;
        }

        await clearLoginAttempts(email);

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          isSuperAdmin: user.isSuperAdmin,
          sessionVersion: user.sessionVersion,
        };
      },
    }),
  ],
  callbacks: {
    ...authConfig.callbacks,
    // The token is bound to the user row. At sign-in it takes `role` and
    // `isSuperAdmin` from the row, its version from signInSessionVersion and
    // the check time `claimsCheckedAt`. Every later read goes through
    // revalidateSessionToken: once the check is older than
    // SESSION_REVALIDATE_MS the row is read again, and no row or another
    // version closes the session. `trigger` and the client's `session`
    // payload are never read, so `POST /api/auth/session` changes nothing.
    // The DB reads run here, not in auth.config.ts, which stays prisma-free.
    async jwt(params) {
      const baseJwt = authConfig.callbacks?.jwt;
      const token = baseJwt ? ((await baseJwt(params)) ?? params.token) : params.token;
      if (!params.user) {
        return revalidateSessionToken(token, Date.now(), readSessionUser);
      }

      // A failed read or a missing row throws: the sign-in fails and Auth.js
      // issues no session cookie. It prints the error with console.error
      // only, so it goes to the app log here first.
      const userId = params.user.id;
      let row: SessionUserRow | null;
      try {
        row = userId ? await readSessionUser(userId) : null;
      } catch (error) {
        log.error("sign_in_user_read_failed", {
          userId,
          errorName: error instanceof Error ? error.name : typeof error,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      if (!row) {
        log.auth("sign_in_refused", { userId, reason: "user_row_missing" });
        throw new Error("The signed-in user has no row");
      }

      return {
        ...token,
        role: row.role,
        isSuperAdmin: row.isSuperAdmin,
        sessionVersion: signInSessionVersion(params.user),
        claimsCheckedAt: Date.now(),
      };
    },
    async signIn({ account, profile, user }) {
      if (account?.provider === "github") {
        const profileEmail =
          profile && typeof profile.email === "string" ? profile.email : null;
        if (!user.email && !profileEmail) {
          return "/auth/error?reason=no_email";
        }
      }

      // Preflight for an OAuth account this instance does not know yet.
      // An existing account signs in even with registration closed. The decision
      // that counts is the one the adapter's createUser takes under the lock.
      if (account && (account.type === "oauth" || account.type === "oidc")) {
        const linked = await prisma.account.findUnique({
          where: {
            provider_providerAccountId: {
              provider: account.provider,
              providerAccountId: account.providerAccountId,
            },
          },
          select: { id: true },
        });
        if (!linked) {
          const userId = await signedInUserId();
          // A signed-in user who already has another GitHub identity: linking
          // this one would leave two. The unique (userId, provider) index
          // refuses the INSERT too, if another link wins a race after this.
          if (
            account.provider === "github" &&
            userId &&
            (await hasGithubAccount(userId))
          ) {
            log.auth("oauth_link_refused", {
              provider: account.provider,
              reason: "github_identity_mismatch",
              stage: "preflight",
              userId,
            });
            return "/auth/error?reason=github_identity_mismatch";
          }

          if (await isSignupOpen()) {
            setPendingOAuthAccount(account);
          } else if (!userId) {
            log.auth("oauth_signup_refused", {
              provider: account.provider,
              reason: "signup_closed",
              stage: "preflight",
            });
            return "/auth/error?reason=signup_closed";
          }
          // A signed-in user who connects GitHub from Settings gets the account
          // linked to them (linkAccount). No pending account: if NextAuth still
          // tried createUser here, it would fail closed.
        }
      }

      setLastSigninProviderCookie(await cookies(), account?.provider);
      return true;
    },
  },
  events: {
    async createUser({ user }) {
      if (user.id) {
        log.auth("user_created", { userId: user.id });
      }
    },
    async signIn({ user, account }) {
      log.auth("sign_in", { userId: user.id });
      // Auth.js never updates an existing Account: store the fresh GitHub
      // tokens of every sign-in, under the token lock. An event cannot block
      // the sign-in: Auth.js catches the error and prints it with console.error
      // only. So the failure goes to the app log here (no token value), then on
      // to Auth.js. The stale pair stays, and the next GitHub call asks for a
      // reconnect again.
      if (account?.provider === "github" && user.id) {
        try {
          await persistGithubSignInTokens({
            userId: user.id,
            providerAccountId: account.providerAccountId,
            access_token: account.access_token,
            refresh_token: account.refresh_token,
            expires_at: account.expires_at,
          });
        } catch (error) {
          log.error("github_sign_in_tokens_failed", {
            userId: user.id,
            errorName: error instanceof Error ? error.name : typeof error,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      }
    },
    async signOut(message) {
      // JWT session strategy → the event payload carries `{ token }`.
      const userId =
        "token" in message ? (message.token?.sub ?? undefined) : undefined;
      log.auth("logout", { userId });
    },
  },
});

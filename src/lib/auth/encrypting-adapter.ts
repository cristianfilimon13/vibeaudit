import type { Adapter, AdapterAccount } from "next-auth/adapters";

import { createUserWithBootstrap } from "@/lib/auth/bootstrap-user";
import { normalizeEmail } from "@/lib/auth/normalize-email";
import {
  getLinkingSession,
  markOAuthRefusal,
  takePendingOAuthAccount,
} from "@/lib/auth/oauth-bootstrap-context";
import { encryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { uniqueViolationFields } from "@/lib/prisma-errors";

function isOneAccountPerProviderViolation(error: unknown): boolean {
  const fields = uniqueViolationFields(error);
  return fields.length === 2 && fields.includes("userId") && fields.includes("provider");
}

// The stored form of an Account: the access and refresh tokens encrypted at
// rest, the id token never kept.
function storedTokens(account: AdapterAccount) {
  return {
    access_token: account.access_token
      ? encryptOAuthToken(account.access_token)
      : account.access_token,
    refresh_token: account.refresh_token
      ? encryptOAuthToken(account.refresh_token)
      : null,
    id_token: null,
  };
}

// Links the account to the user of the session cookie the route checked. The
// row lock orders the INSERT against a credential change: a change that
// committed first moved the version, and the link is refused; a change that
// comes later waits for the link, and the token keeps the captured version.
// Null when the session closed in between.
async function linkToSignedInUser(
  account: AdapterAccount,
  capturedVersion: number
): Promise<AdapterAccount | null> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ sessionVersion: number }[]>`
      SELECT "sessionVersion" FROM "users" WHERE "id" = ${account.userId} FOR UPDATE
    `;
    if (rows[0]?.sessionVersion !== capturedVersion) return null;

    const tokens = storedTokens(account);
    const created = await tx.account.create({
      data: {
        userId: account.userId,
        type: account.type,
        provider: account.provider,
        providerAccountId: account.providerAccountId,
        access_token: tokens.access_token ?? null,
        refresh_token: tokens.refresh_token,
        id_token: tokens.id_token,
        expires_at: account.expires_at ?? null,
        token_type: account.token_type ?? null,
        scope: account.scope ?? null,
        session_state:
          typeof account.session_state === "string" ? account.session_state : null,
      },
    });
    return created as unknown as AdapterAccount;
  });
}

export function encryptingAdapter(base: Adapter): Adapter {
  return {
    ...base,
    // One read: the user row, with every column the sign-in needs, including
    // the session version the new token takes. NextAuth calls this twice in
    // one callback; each call is its own snapshot.
    async getUserByAccount({ provider, providerAccountId }) {
      return prisma.user.findFirst({
        where: { accounts: { some: { provider, providerAccountId } } },
      });
    },
    // NextAuth calls createUser only for a new OAuth sign-in (Credentials
    // users come from POST /api/auth/register). The user and its Account are
    // created by the bootstrap service, in one transaction under the first-account
    // lock. The `signIn` callback put the account in the request context.
    async createUser(user) {
      const account = takePendingOAuthAccount();
      if (!account || !user.email) {
        log.auth("oauth_create_user_refused", {
          reason: account ? "no_email" : "no_pending_account",
          provider: account?.provider,
        });
        throw new Error(
          "createUser needs a pending OAuth account and an email from the signIn callback"
        );
      }

      // createUserWithBootstrap logs the creation and the refusal.
      const result = await createUserWithBootstrap({
        email: normalizeEmail(user.email),
        name: user.name ?? null,
        image: user.image ?? null,
        account,
      });

      if (!result.ok) {
        if (result.reason === "SIGNUP_CLOSED") {
          // The route wrapper turns this into /auth/error?reason=signup_closed.
          markOAuthRefusal("signup_closed");
        }
        throw new Error(`OAuth sign-up refused: ${result.reason}`);
      }

      // The final role, isSuperAdmin and emailVerified, so the first JWT already
      // carries the admin rights.
      return result.user;
    },
    // NextAuth calls linkAccount right after createUser, for an Account the
    // bootstrap transaction already inserted. Same owner → no second INSERT.
    // Another owner → refuse: an Account is never moved to a different user.
    // For a signed-in user (Settings → Connected accounts) the INSERT runs
    // under the user's row lock, and only while the version of the session
    // cookie is still the row's.
    async linkAccount(account): Promise<AdapterAccount | null | undefined> {
      if (!base.linkAccount) return undefined;

      const existing = await prisma.account.findUnique({
        where: {
          provider_providerAccountId: {
            provider: account.provider,
            providerAccountId: account.providerAccountId,
          },
        },
      });
      if (existing) {
        if (existing.userId === account.userId) {
          return existing as unknown as AdapterAccount;
        }
        log.auth("oauth_link_account_refused", {
          reason: "linked_to_another_user",
          provider: account.provider,
          userId: account.userId,
        });
        throw new Error(
          `This ${account.provider} account is already linked to another user`
        );
      }

      const linking = getLinkingSession();
      if (linking && linking.userId !== account.userId) {
        log.auth("oauth_link_account_refused", {
          reason: "linking_session_mismatch",
          provider: account.provider,
          userId: account.userId,
        });
        throw new Error("The account does not belong to the signed-in user");
      }

      try {
        if (linking) {
          const linked = await linkToSignedInUser(account, linking.sessionVersion);
          if (linked) return linked;
          log.auth("oauth_link_account_refused", {
            reason: "session_revoked",
            provider: account.provider,
            userId: account.userId,
          });
          // The route wrapper turns this into /auth/error?reason=session_revoked.
          markOAuthRefusal("session_revoked");
          throw new Error("The session closed before the account was linked");
        }

        const linked = await base.linkAccount({
          ...account,
          ...storedTokens(account),
        } as unknown as AdapterAccount);
        return linked ?? undefined;
      } catch (error) {
        // One account per provider and user: the user already has another
        // identity of this provider. The signIn preflight refuses that case;
        // this is the INSERT that lost a race with another link.
        if (isOneAccountPerProviderViolation(error)) {
          log.auth("oauth_link_account_refused", {
            reason: "github_identity_mismatch",
            provider: account.provider,
            userId: account.userId,
          });
          // The route wrapper turns this into /auth/error?reason=github_identity_mismatch.
          markOAuthRefusal("github_identity_mismatch");
        }
        throw error;
      }
    },
  };
}

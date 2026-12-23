import type { User } from "@/generated/prisma";
import { encryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

// The only way a new User row is created. The first account on an empty
// instance becomes ADMIN + isSuperAdmin; after that, registration is closed
// unless ALLOW_SIGNUP=true. Every creation takes this transaction-scoped
// advisory lock, so two concurrent sign-ups on an empty instance cannot both
// see `count === 0`. Single-bigint key: its key space does not overlap the
// two-int4 keys of the audit-run lock (src/lib/queue/run-lock.ts).
export const BOOTSTRAP_LOCK_KEY = 50_001;

export type BootstrapAccountInput = {
  type: string;
  provider: string;
  providerAccountId: string;
  access_token?: string | null;
  refresh_token?: string | null;
  token_type?: string | null;
  scope?: string | null;
  expires_at?: number | null;
};

export type BootstrapUserInput = {
  email: string; // already normalized (normalizeEmail)
  name: string | null;
  passwordHash?: string | null;
  image?: string | null;
  account?: BootstrapAccountInput;
};

export type BootstrapUserResult =
  | { ok: true; user: User; firstUser: boolean }
  | { ok: false; reason: "SIGNUP_CLOSED" | "EMAIL_TAKEN" };

export async function createUserWithBootstrap(
  input: BootstrapUserInput
): Promise<BootstrapUserResult> {
  const allowSignup = validateEnv().ALLOW_SIGNUP;

  const result = await prisma.$transaction(
    async (tx): Promise<BootstrapUserResult> => {
      // Released at COMMIT/ROLLBACK. Under READ COMMITTED every statement below
      // takes a fresh snapshot, so it sees the row the previous holder committed.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BOOTSTRAP_LOCK_KEY}::bigint)`;

      // No filter: User has no soft-delete column.
      const userCount = await tx.user.count();
      const firstUser = userCount === 0;
      // Closed before the email lookup: a closed instance answers every
      // registration the same way, so the answer does not reveal which emails
      // have an account.
      if (!firstUser && !allowSignup) {
        return { ok: false, reason: "SIGNUP_CLOSED" };
      }

      const existing = await tx.user.findUnique({
        where: { email: input.email },
        select: { id: true },
      });
      if (existing) {
        return { ok: false, reason: "EMAIL_TAKEN" };
      }

      const user = await tx.user.create({
        data: {
          email: input.email,
          name: input.name,
          password: input.passwordHash ?? null,
          image: input.image ?? null,
          role: firstUser ? "ADMIN" : "USER",
          isSuperAdmin: firstUser,
          // There is no email-verification flow: every new account is verified.
          emailVerified: new Date(),
        },
      });

      if (input.account) {
        const { account } = input;
        // Same storage rule as encryptingAdapter.linkAccount: the access and
        // refresh tokens are encrypted at rest, the id token is never kept.
        await tx.account.create({
          data: {
            userId: user.id,
            type: account.type,
            provider: account.provider,
            providerAccountId: account.providerAccountId,
            access_token: account.access_token
              ? encryptOAuthToken(account.access_token)
              : (account.access_token ?? null),
            token_type: account.token_type ?? null,
            scope: account.scope ?? null,
            expires_at: account.expires_at ?? null,
            refresh_token: account.refresh_token
              ? encryptOAuthToken(account.refresh_token)
              : null,
            id_token: null,
          },
        });
      }

      return { ok: true, user, firstUser };
    }
  );

  if (result.ok) {
    log.auth("bootstrap_user_created", {
      userId: result.user.id,
      role: result.user.role,
      firstUser: result.firstUser,
      provider: input.account?.provider ?? "credentials",
    });
  } else {
    log.auth("bootstrap_user_refused", {
      reason: result.reason,
      provider: input.account?.provider ?? "credentials",
    });
  }

  return result;
}

// Preflight only (no lock): decides what the auth pages show. The decision that
// counts is the one createUserWithBootstrap takes under the lock.
export async function isSignupOpen(): Promise<boolean> {
  if (validateEnv().ALLOW_SIGNUP) return true;
  return (await prisma.user.count()) === 0;
}

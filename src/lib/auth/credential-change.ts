import type { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";

/** A change to how an existing user signs in. */
export type CredentialChange =
  | { kind: "set_password"; passwordHash: string; markEmailVerified: boolean }
  | { kind: "remove_password" }
  | { kind: "unlink_account"; provider: string };

/**
 * The only writer of a credential on an existing user: a new password hash, a
 * removed password, an unlinked sign-in account. The same write increments
 * `User.sessionVersion`, so every session issued before the change closes at
 * its next check (revalidateSessionToken in ./session-revalidation.ts). A
 * source-scan test fails on such a write anywhere else.
 */
export async function applyCredentialChange(
  userId: string,
  change: CredentialChange
): Promise<void> {
  await prisma.$transaction((tx) => applyCredentialChangeInTx(tx, userId, change));
}

/**
 * The writes of applyCredentialChange, inside the caller's transaction: a
 * caller that checks the user's sign-in methods first keeps the check and the
 * write in one transaction.
 */
export async function applyCredentialChangeInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  change: CredentialChange
): Promise<void> {
  switch (change.kind) {
    case "set_password":
      await tx.user.update({
        where: { id: userId },
        data: {
          password: change.passwordHash,
          ...(change.markEmailVerified ? { emailVerified: new Date() } : {}),
          sessionVersion: { increment: 1 },
        },
      });
      return;
    case "remove_password":
      await tx.user.update({
        where: { id: userId },
        data: { password: null, sessionVersion: { increment: 1 } },
      });
      return;
    case "unlink_account":
      await tx.account.deleteMany({
        where: { userId, provider: change.provider },
      });
      await tx.user.update({
        where: { id: userId },
        data: { sessionVersion: { increment: 1 } },
      });
      return;
  }
}

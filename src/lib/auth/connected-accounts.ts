import type { Prisma } from "@/generated/prisma";
import { applyCredentialChangeInTx } from "@/lib/auth/credential-change";
import { isGithubAppEnabled } from "@/lib/env";
import { prisma } from "@/lib/prisma";

export const CONNECTED_ACCOUNT_PROVIDERS = ["credentials", "github"] as const;

export type ConnectedAccountProvider =
  (typeof CONNECTED_ACCOUNT_PROVIDERS)[number];

export interface ConnectedAccount {
  provider: ConnectedAccountProvider;
  connected: boolean;
  canDisconnect: boolean;
}

export class LastProviderError extends Error {
  constructor() {
    super("Cannot disconnect the last sign-in method");
    this.name = "LastProviderError";
  }
}

export class UnknownProviderError extends Error {
  constructor(provider: string) {
    super(`Unknown sign-in provider: ${provider}`);
    this.name = "UnknownProviderError";
  }
}

function assertProvider(provider: string): asserts provider is ConnectedAccountProvider {
  if (
    !CONNECTED_ACCOUNT_PROVIDERS.includes(
      provider as ConnectedAccountProvider
    )
  ) {
    throw new UnknownProviderError(provider);
  }
}

async function getProviderState(
  userId: string,
  client: Prisma.TransactionClient = prisma
) {
  const [user, accounts] = await Promise.all([
    client.user.findUnique({
      where: { id: userId },
      select: {
        password: true,
        emailVerified: true,
      },
    }),
    client.account.findMany({
      where: { userId, provider: "github" },
      select: { provider: true },
      take: 10,
    }),
  ]);

  const connected = new Set<ConnectedAccountProvider>();
  if (user?.password) connected.add("credentials");
  for (const account of accounts) {
    if (account.provider === "github") {
      connected.add(account.provider);
    }
  }

  // A linked method is usable only if it can sign in today. Credentials need
  // a verified email (the same gate as `authorize` in src/lib/auth.ts). GitHub
  // needs the App: without the GITHUB_APP_* set the provider is not registered.
  const usable = new Set<ConnectedAccountProvider>();
  if (connected.has("credentials") && user?.emailVerified) {
    usable.add("credentials");
  }
  if (connected.has("github") && isGithubAppEnabled()) {
    usable.add("github");
  }

  return {
    connected,
    usable,
  };
}

type ProviderState = Awaited<ReturnType<typeof getProviderState>>;

// A linked method may go only if another usable method stays.
function canDisconnect(
  provider: ConnectedAccountProvider,
  { connected, usable }: ProviderState
): boolean {
  if (!connected.has(provider)) return false;
  return [...usable].some((method) => method !== provider);
}

export async function listConnectedAccounts(
  userId: string
): Promise<ConnectedAccount[]> {
  const state = await getProviderState(userId);

  return CONNECTED_ACCOUNT_PROVIDERS.map((provider) => ({
    provider,
    connected: state.connected.has(provider),
    canDisconnect: canDisconnect(provider, state),
  }));
}

export async function disconnectAccount(
  userId: string,
  provider: string
): Promise<{ disconnected: boolean }> {
  assertProvider(provider);

  // The row lock orders the disconnects of one user: the second reads the
  // methods after the first committed, so the check and the write see the
  // same state and the last usable method always stays.
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
    const state = await getProviderState(userId, tx);

    if (!state.connected.has(provider)) {
      return { disconnected: false };
    }

    if (!canDisconnect(provider, state)) {
      throw new LastProviderError();
    }

    // The change increments the session version in the same write, so every
    // session of the user closes, the current one included.
    if (provider === "credentials") {
      await applyCredentialChangeInTx(tx, userId, { kind: "remove_password" });
      return { disconnected: true };
    }

    await applyCredentialChangeInTx(tx, userId, { kind: "unlink_account", provider });
    return { disconnected: true };
  });
}

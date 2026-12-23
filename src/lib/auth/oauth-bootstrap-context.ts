import { AsyncLocalStorage } from "node:async_hooks";

import type { BootstrapAccountInput } from "@/lib/auth/bootstrap-user";

// Carries the OAuth account from the `signIn` callback to the
// adapter's `createUser`, and the adapter's refusal back to the route wrapper,
// within one `/api/auth/*` request. NextAuth calls `createUser` with the profile
// only, so the account (and its token) has no other way to reach the bootstrap
// transaction.
//
// It also carries the linking session: the user and the session version of the
// session cookie the route checked before NextAuth ran. Only a callback with a
// valid cookie has one. The `signIn` callback, the adapter's `linkAccount` and
// the `jwt` callback read it instead of the cookie, which NextAuth decodes
// without the version check.
//
// The route wrapper creates the mutable state object with `run`. The callback
// and the adapter mutate that same object. `enterWith` from the callback would
// not work: it swaps the store only for the callback's own async continuation,
// and NextAuth calls the adapter from its caller's chain.

type OAuthRefusal = "signup_closed" | "github_identity_mismatch" | "session_revoked";

type LinkingSession = { userId: string; sessionVersion: number };

type OAuthBootstrapState = {
  account: BootstrapAccountInput | null;
  refusal: OAuthRefusal | null;
  linkingSession: LinkingSession | null;
};

const storage = new AsyncLocalStorage<OAuthBootstrapState>();

function requireState(caller: string): OAuthBootstrapState {
  const state = storage.getStore();
  if (!state) {
    throw new Error(
      `${caller} called outside runWithOAuthBootstrapContext (wrap the /api/auth handler)`
    );
  }
  return state;
}

export function runWithOAuthBootstrapContext<T>(
  fn: () => Promise<T>
): Promise<T> {
  return storage.run({ account: null, refusal: null, linkingSession: null }, fn);
}

export function setPendingOAuthAccount(account: BootstrapAccountInput): void {
  const state = requireState("setPendingOAuthAccount");
  // Copy only the fields the bootstrap service stores. The `signIn` account also
  // carries the id token, which is never kept, not even here.
  state.account = {
    type: account.type,
    provider: account.provider,
    providerAccountId: account.providerAccountId,
    access_token: account.access_token ?? null,
    refresh_token: account.refresh_token ?? null,
    token_type: account.token_type ?? null,
    scope: account.scope ?? null,
    expires_at: account.expires_at ?? null,
  };
}

// Read once: a second `createUser` in the same request finds nothing and fails
// closed.
export function takePendingOAuthAccount(): BootstrapAccountInput | null {
  const state = storage.getStore();
  if (!state) return null;
  const { account } = state;
  state.account = null;
  return account;
}

export function markOAuthRefusal(reason: OAuthRefusal): void {
  requireState("markOAuthRefusal").refusal = reason;
}

export function getOAuthRefusal(): OAuthRefusal | null {
  return storage.getStore()?.refusal ?? null;
}

export function setLinkingSession(session: LinkingSession): void {
  requireState("setLinkingSession").linkingSession = {
    userId: session.userId,
    sessionVersion: session.sessionVersion,
  };
}

export function getLinkingSession(): LinkingSession | null {
  return storage.getStore()?.linkingSession ?? null;
}

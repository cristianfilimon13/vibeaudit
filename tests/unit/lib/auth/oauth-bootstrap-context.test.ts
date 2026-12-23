import { describe, expect, it } from "vitest";

import type { BootstrapAccountInput } from "@/lib/auth/bootstrap-user";
import {
  getLinkingSession,
  getOAuthRefusal,
  markOAuthRefusal,
  runWithOAuthBootstrapContext,
  setLinkingSession,
  setPendingOAuthAccount,
  takePendingOAuthAccount,
} from "@/lib/auth/oauth-bootstrap-context";

function githubAccount(providerAccountId = "gh-1"): BootstrapAccountInput {
  return {
    type: "oauth",
    provider: "github",
    providerAccountId,
    access_token: "gho_access",
    token_type: "bearer",
    scope: "read:user,user:email",
    expires_at: 1_900_000_000,
  };
}

// Yield to the event loop, the way NextAuth awaits I/O between the signIn
// callback and the adapter.
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

describe("oauth-bootstrap-context", () => {
  it("hands the account from one call to a later one in the same context, once", async () => {
    const taken = await runWithOAuthBootstrapContext(async () => {
      setPendingOAuthAccount(githubAccount());
      await tick();
      const first = takePendingOAuthAccount();
      const second = takePendingOAuthAccount();
      return { first, second };
    });

    expect(taken.first).toEqual({ ...githubAccount(), refresh_token: null });
    expect(taken.second).toBeNull();
  });

  it("keeps only the fields the bootstrap service stores: the refresh token, never the id token", async () => {
    const taken = await runWithOAuthBootstrapContext(async () => {
      setPendingOAuthAccount({
        ...githubAccount(),
        refresh_token: "ghr_refresh",
        id_token: "id-token",
      } as BootstrapAccountInput);
      return takePendingOAuthAccount();
    });

    expect(taken).toEqual({ ...githubAccount(), refresh_token: "ghr_refresh" });
    expect(taken).not.toHaveProperty("id_token");
  });

  it("keeps a missing refresh token as null", async () => {
    const taken = await runWithOAuthBootstrapContext(async () => {
      setPendingOAuthAccount(githubAccount());
      return takePendingOAuthAccount();
    });

    expect(taken?.refresh_token).toBeNull();
  });

  it("reaches the account set inside a nested async call (the callback) from a sibling call (the adapter)", async () => {
    async function signInCallback() {
      await tick();
      setPendingOAuthAccount(githubAccount("gh-nested"));
    }
    async function adapterCreateUser() {
      await tick();
      return takePendingOAuthAccount();
    }

    const taken = await runWithOAuthBootstrapContext(async () => {
      await signInCallback();
      return adapterCreateUser();
    });

    expect(taken?.providerAccountId).toBe("gh-nested");
  });

  it("isolates two requests that run at the same time", async () => {
    const run = (id: string, refuse: boolean) =>
      runWithOAuthBootstrapContext(async () => {
        setPendingOAuthAccount(githubAccount(id));
        await tick();
        if (refuse) markOAuthRefusal("signup_closed");
        await tick();
        return {
          account: takePendingOAuthAccount()?.providerAccountId,
          refusal: getOAuthRefusal(),
        };
      });

    const [a, b] = await Promise.all([run("gh-a", true), run("gh-b", false)]);

    expect(a).toEqual({ account: "gh-a", refusal: "signup_closed" });
    expect(b).toEqual({ account: "gh-b", refusal: null });
  });

  it.each(["signup_closed", "github_identity_mismatch", "session_revoked"] as const)(
    "records a %s refusal for the wrapper to read",
    async (reason) => {
      const refusal = await runWithOAuthBootstrapContext(async () => {
        expect(getOAuthRefusal()).toBeNull();
        markOAuthRefusal(reason);
        return getOAuthRefusal();
      });

      expect(refusal).toBe(reason);
    }
  );

  it("hands the linking session to every later call in the same context, as often as it is read", async () => {
    async function adapterLinkAccount() {
      await tick();
      return getLinkingSession();
    }

    const seen = await runWithOAuthBootstrapContext(async () => {
      expect(getLinkingSession()).toBeNull();
      setLinkingSession({ userId: "user-1", sessionVersion: 3 });
      const fromAdapter = await adapterLinkAccount();
      return { fromAdapter, again: getLinkingSession() };
    });

    expect(seen).toEqual({
      fromAdapter: { userId: "user-1", sessionVersion: 3 },
      again: { userId: "user-1", sessionVersion: 3 },
    });
  });

  it("keeps a copy of the linking session: a later change to the caller's object changes nothing", async () => {
    const stored = await runWithOAuthBootstrapContext(async () => {
      const session = { userId: "user-1", sessionVersion: 0 };
      setLinkingSession(session);
      session.sessionVersion = 7;
      session.userId = "user-2";
      return getLinkingSession();
    });

    expect(stored).toEqual({ userId: "user-1", sessionVersion: 0 });
  });

  it("isolates the linking session of two requests that run at the same time", async () => {
    const run = (userId: string | null) =>
      runWithOAuthBootstrapContext(async () => {
        if (userId) setLinkingSession({ userId, sessionVersion: 1 });
        await tick();
        return getLinkingSession()?.userId ?? null;
      });

    const [a, b] = await Promise.all([run("user-a"), run(null)]);

    expect(a).toBe("user-a");
    expect(b).toBeNull();
  });

  it("starts every context empty", async () => {
    await runWithOAuthBootstrapContext(async () => {
      setPendingOAuthAccount(githubAccount());
      markOAuthRefusal("signup_closed");
      setLinkingSession({ userId: "user-1", sessionVersion: 0 });
    });

    const state = await runWithOAuthBootstrapContext(async () => ({
      account: takePendingOAuthAccount(),
      refusal: getOAuthRefusal(),
      linkingSession: getLinkingSession(),
    }));

    expect(state).toEqual({ account: null, refusal: null, linkingSession: null });
  });

  it("refuses to store an account, a refusal or a linking session outside a context", () => {
    expect(() => setPendingOAuthAccount(githubAccount())).toThrow(
      /outside runWithOAuthBootstrapContext/
    );
    expect(() => markOAuthRefusal("signup_closed")).toThrow(
      /outside runWithOAuthBootstrapContext/
    );
    expect(() => setLinkingSession({ userId: "user-1", sessionVersion: 0 })).toThrow(
      /setLinkingSession called outside runWithOAuthBootstrapContext/
    );
  });

  it("reads nothing outside a context", () => {
    expect(takePendingOAuthAccount()).toBeNull();
    expect(getOAuthRefusal()).toBeNull();
    expect(getLinkingSession()).toBeNull();
  });

  it("returns what the wrapped function returns, and rejects with what it throws", async () => {
    await expect(runWithOAuthBootstrapContext(async () => 42)).resolves.toBe(42);
    await expect(
      runWithOAuthBootstrapContext(async () => {
        throw new Error("handler failed");
      })
    ).rejects.toThrow("handler failed");
  });
});

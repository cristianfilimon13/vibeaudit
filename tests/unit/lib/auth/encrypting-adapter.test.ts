import type { Adapter, AdapterAccount, AdapterUser } from "next-auth/adapters";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Prisma } from "@/generated/prisma";
import type { BootstrapAccountInput } from "@/lib/auth/bootstrap-user";
import {
  getOAuthRefusal,
  runWithOAuthBootstrapContext,
  setLinkingSession,
  setPendingOAuthAccount,
  takePendingOAuthAccount,
} from "@/lib/auth/oauth-bootstrap-context";
import { decryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";
import { encryptingAdapter } from "@/lib/auth/encrypting-adapter";

import { adapterUniqueIndexViolationMeta } from "../../../fixtures/prisma-errors";

const mocks = vi.hoisted(() => ({
  createUserWithBootstrap: vi.fn(),
  findAccount: vi.fn(),
  findUserFirst: vi.fn(),
  transaction: vi.fn(),
  lockedVersion: vi.fn(),
  createAccount: vi.fn(),
  logAuth: vi.fn(),
}));

vi.mock("@/lib/auth/bootstrap-user", () => ({
  createUserWithBootstrap: mocks.createUserWithBootstrap,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    account: { findUnique: mocks.findAccount },
    user: { findFirst: mocks.findUserFirst },
    $transaction: mocks.transaction,
  },
}));

// The interactive transaction client linkAccount gets for a signed-in user.
const tx = {
  $queryRaw: mocks.lockedVersion,
  account: { create: mocks.createAccount },
};

vi.mock("@/lib/logger", () => ({
  log: { auth: mocks.logAuth, info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_AUTH_SECRET = "test-auth-secret-value-for-hkdf-derivation";

function buildAccount(overrides: Partial<AdapterAccount> = {}): AdapterAccount {
  return {
    userId: "user-1",
    type: "oauth",
    provider: "github",
    providerAccountId: "github-user-1",
    access_token: "oauth-access-token",
    refresh_token: "oauth-refresh-token",
    id_token: "oauth-id-token",
    ...overrides,
  };
}

function pendingAccount(): BootstrapAccountInput {
  return {
    type: "oauth",
    provider: "github",
    providerAccountId: "github-user-1",
    access_token: "oauth-access-token",
    token_type: "bearer",
    scope: "read:user,user:email",
    expires_at: null,
    refresh_token: "oauth-refresh-token",
  };
}

// A unique violation from `@prisma/adapter-pg` 7.10, on the index of `table`.
function uniqueViolation(index: string, table = "accounts") {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "7",
    meta: adapterUniqueIndexViolationMeta("Account", table, index),
  });
}

// Runs linkAccount inside a request context and reports how it ended.
// `linking`: the session cookie the route checked (a signed-in user).
async function linkInContext(
  adapter: Adapter,
  account: AdapterAccount,
  linking?: { userId: string; sessionVersion: number }
) {
  return runWithOAuthBootstrapContext(async () => {
    if (linking) setLinkingSession(linking);
    let result: AdapterAccount | null | undefined;
    const error = await Promise.resolve(adapter.linkAccount?.(account)).then(
      (linked) => {
        result = linked;
        return null;
      },
      (thrown: unknown) => thrown
    );
    return { result, error, refusal: getOAuthRefusal() };
  });
}

// What NextAuth passes to createUser: the provider profile plus a random id.
function profileUser(overrides: Partial<AdapterUser> = {}): AdapterUser {
  return {
    id: "random-uuid-from-nextauth",
    email: "Octo@Example.com",
    name: "Octo Cat",
    image: "https://avatars.githubusercontent.com/u/1",
    emailVerified: null,
    role: "USER",
    ...overrides,
  };
}

const adminRow = {
  id: "user-admin",
  email: "octo@example.com",
  name: "Octo Cat",
  image: "https://avatars.githubusercontent.com/u/1",
  password: null,
  role: "ADMIN",
  isSuperAdmin: true,
  emailVerified: new Date("2026-11-19T10:00:00Z"),
};

describe("encryptingAdapter", () => {
  beforeEach(() => {
    process.env.AUTH_SECRET = TEST_AUTH_SECRET;
    mocks.createUserWithBootstrap.mockReset();
    mocks.findAccount.mockReset();
    mocks.findAccount.mockResolvedValue(null);
    mocks.findUserFirst.mockReset();
    mocks.transaction.mockReset();
    mocks.transaction.mockImplementation(
      async (run: (client: typeof tx) => Promise<unknown>) => run(tx)
    );
    mocks.lockedVersion.mockReset();
    mocks.lockedVersion.mockResolvedValue([{ sessionVersion: 4 }]);
    mocks.createAccount.mockReset();
    mocks.createAccount.mockImplementation(async ({ data }: { data: object }) => ({
      id: "account-new",
      ...data,
    }));
    mocks.logAuth.mockReset();
  });

  describe("getUserByAccount", () => {
    it("reads the user with exactly one findFirst on its accounts, never account.findUnique", async () => {
      const row = { ...adminRow, sessionVersion: 3 };
      mocks.findUserFirst.mockResolvedValue(row);
      const baseGetUserByAccount = vi.fn();
      const adapter = encryptingAdapter({ getUserByAccount: baseGetUserByAccount });

      const user = await adapter.getUserByAccount?.({
        provider: "github",
        providerAccountId: "github-user-1",
      });

      expect(user).toBe(row);
      expect(mocks.findUserFirst).toHaveBeenCalledOnce();
      expect(mocks.findUserFirst).toHaveBeenCalledWith({
        where: {
          accounts: { some: { provider: "github", providerAccountId: "github-user-1" } },
        },
      });
      expect(mocks.findAccount).not.toHaveBeenCalled();
      expect(baseGetUserByAccount).not.toHaveBeenCalled();
    });

    it("returns null for an unknown account", async () => {
      mocks.findUserFirst.mockResolvedValue(null);
      const adapter = encryptingAdapter({});

      expect(
        await adapter.getUserByAccount?.({ provider: "github", providerAccountId: "unknown" })
      ).toBeNull();
    });
  });

  describe("linkAccount", () => {
    it("encrypts access_token and refresh_token and nulls id_token before linkAccount", async () => {
      const linkAccount = vi.fn(async (account: AdapterAccount) => account);
      const base: Adapter = { linkAccount };
      const adapter = encryptingAdapter(base);

      const result = await adapter.linkAccount?.(buildAccount());

      expect(linkAccount).toHaveBeenCalledOnce();
      const stored = linkAccount.mock.calls[0][0] as AdapterAccount;
      expect(stored.access_token).toMatch(/^v2:/);
      expect(stored.access_token).not.toBe("oauth-access-token");
      expect(decryptOAuthToken(stored.access_token ?? "")).toBe(
        "oauth-access-token"
      );
      expect(stored.refresh_token).toMatch(/^v2:/);
      expect(decryptOAuthToken(stored.refresh_token ?? "")).toBe(
        "oauth-refresh-token"
      );
      expect(stored.id_token).toBeNull();
      expect(result).toBe(stored);
    });

    it("passes through null access_token without encrypting, and stores no refresh token without one", async () => {
      const linkAccount = vi.fn(async (account: AdapterAccount) => account);
      const base: Adapter = { linkAccount };
      const adapter = encryptingAdapter(base);

      await adapter.linkAccount?.(
        buildAccount({ access_token: undefined, refresh_token: undefined })
      );

      const stored = linkAccount.mock.calls[0][0] as AdapterAccount;
      expect(stored.access_token).toBeUndefined();
      expect(stored.refresh_token).toBeNull();
      expect(stored.id_token).toBeNull();
    });

    it("marks a github_identity_mismatch refusal and rethrows when the user already has a GitHub account", async () => {
      const violation = uniqueViolation("accounts_userId_provider_key");
      const adapter = encryptingAdapter({
        linkAccount: vi.fn(async () => {
          throw violation;
        }),
      });

      const outcome = await linkInContext(adapter, buildAccount());

      expect(outcome.error).toBe(violation);
      expect(outcome.refusal).toBe("github_identity_mismatch");
      expect(mocks.logAuth).toHaveBeenCalledWith(
        "oauth_link_account_refused",
        expect.objectContaining({
          reason: "github_identity_mismatch",
          provider: "github",
          userId: "user-1",
        })
      );
    });

    it("rethrows any other unique violation without a refusal", async () => {
      const violation = uniqueViolation("accounts_provider_providerAccountId_key");
      const adapter = encryptingAdapter({
        linkAccount: vi.fn(async () => {
          throw violation;
        }),
      });

      const outcome = await linkInContext(adapter, buildAccount());

      expect(outcome.error).toBe(violation);
      expect(outcome.refusal).toBeNull();
    });

    it("looks the pair up by provider and providerAccountId", async () => {
      const adapter = encryptingAdapter({ linkAccount: vi.fn() });

      await adapter.linkAccount?.(buildAccount());

      expect(mocks.findAccount).toHaveBeenCalledWith({
        where: {
          provider_providerAccountId: {
            provider: "github",
            providerAccountId: "github-user-1",
          },
        },
      });
    });

    it("returns the existing row without an INSERT when the same user already has the pair", async () => {
      const existing = { id: "account-1", ...buildAccount(), access_token: "v2:stored" };
      mocks.findAccount.mockResolvedValue(existing);
      const linkAccount = vi.fn();
      const adapter = encryptingAdapter({ linkAccount });

      const result = await adapter.linkAccount?.(buildAccount());

      expect(result).toBe(existing);
      expect(linkAccount).not.toHaveBeenCalled();
    });

    it("refuses to move the pair to another user", async () => {
      mocks.findAccount.mockResolvedValue({
        id: "account-1",
        ...buildAccount({ userId: "user-owner" }),
      });
      const linkAccount = vi.fn();
      const adapter = encryptingAdapter({ linkAccount });

      await expect(
        adapter.linkAccount?.(buildAccount({ userId: "user-intruder" }))
      ).rejects.toThrow(/already linked to another user/);
      expect(linkAccount).not.toHaveBeenCalled();
      expect(mocks.logAuth).toHaveBeenCalledWith(
        "oauth_link_account_refused",
        expect.objectContaining({ reason: "linked_to_another_user" })
      );
    });
  });

  describe("linkAccount for a signed-in user", () => {
    const LINKING = { userId: "user-1", sessionVersion: 4 };

    it("locks the user row and inserts the account in the same transaction while the version holds", async () => {
      const baseLinkAccount = vi.fn();
      const adapter = encryptingAdapter({ linkAccount: baseLinkAccount });

      const outcome = await linkInContext(
        adapter,
        buildAccount({ expires_at: 1_900_000_000, token_type: "bearer", scope: "read:user" }),
        LINKING
      );

      expect(outcome.error).toBeNull();
      expect(outcome.refusal).toBeNull();
      expect(mocks.transaction).toHaveBeenCalledOnce();
      const [sql, userId] = mocks.lockedVersion.mock.calls[0] as [TemplateStringsArray, string];
      expect(sql.join("?").replace(/\s+/g, " ").trim()).toBe(
        'SELECT "sessionVersion" FROM "users" WHERE "id" = ? FOR UPDATE'
      );
      expect(userId).toBe("user-1");
      expect(mocks.createAccount).toHaveBeenCalledOnce();
      const { data } = mocks.createAccount.mock.calls[0][0] as {
        data: Record<string, unknown>;
      };
      expect(data).toMatchObject({
        userId: "user-1",
        type: "oauth",
        provider: "github",
        providerAccountId: "github-user-1",
        id_token: null,
        expires_at: 1_900_000_000,
        token_type: "bearer",
        scope: "read:user",
        session_state: null,
      });
      expect(decryptOAuthToken(data.access_token as string)).toBe("oauth-access-token");
      expect(decryptOAuthToken(data.refresh_token as string)).toBe("oauth-refresh-token");
      expect(outcome.result).toMatchObject({ id: "account-new", userId: "user-1" });
      expect(baseLinkAccount).not.toHaveBeenCalled();
    });

    it.each([
      ["a later version", [{ sessionVersion: 5 }]],
      ["no user row", []],
    ])("refuses with session_revoked on %s, without an INSERT", async (_label, rows) => {
      mocks.lockedVersion.mockResolvedValue(rows);
      const baseLinkAccount = vi.fn();
      const adapter = encryptingAdapter({ linkAccount: baseLinkAccount });

      const outcome = await linkInContext(adapter, buildAccount(), LINKING);

      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toMatch(/session closed/);
      expect(outcome.refusal).toBe("session_revoked");
      expect(mocks.createAccount).not.toHaveBeenCalled();
      expect(baseLinkAccount).not.toHaveBeenCalled();
      expect(mocks.logAuth).toHaveBeenCalledWith("oauth_link_account_refused", {
        reason: "session_revoked",
        provider: "github",
        userId: "user-1",
      });
    });

    it("maps the one-GitHub-account-per-user violation of the locked INSERT to github_identity_mismatch", async () => {
      const violation = uniqueViolation("accounts_userId_provider_key");
      mocks.createAccount.mockRejectedValue(violation);
      const adapter = encryptingAdapter({ linkAccount: vi.fn() });

      const outcome = await linkInContext(adapter, buildAccount(), LINKING);

      expect(outcome.error).toBe(violation);
      expect(outcome.refusal).toBe("github_identity_mismatch");
    });

    it("fails closed when the account is for another user than the linking session", async () => {
      const baseLinkAccount = vi.fn();
      const adapter = encryptingAdapter({ linkAccount: baseLinkAccount });

      const outcome = await linkInContext(
        adapter,
        buildAccount({ userId: "user-2" }),
        LINKING
      );

      expect(outcome.error).toBeInstanceOf(Error);
      expect(outcome.refusal).toBeNull();
      expect(mocks.transaction).not.toHaveBeenCalled();
      expect(baseLinkAccount).not.toHaveBeenCalled();
    });

    it("checks the existing pair first: the same owner gets the row back without a lock", async () => {
      const existing = { id: "account-1", ...buildAccount(), access_token: "v2:stored" };
      mocks.findAccount.mockResolvedValue(existing);
      const adapter = encryptingAdapter({ linkAccount: vi.fn() });

      const outcome = await linkInContext(adapter, buildAccount(), LINKING);

      expect(outcome.result).toBe(existing);
      expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("links through the base adapter, with no lock, when nobody is signed in", async () => {
      const baseLinkAccount = vi.fn(async (account: AdapterAccount) => account);
      const adapter = encryptingAdapter({ linkAccount: baseLinkAccount });

      const outcome = await linkInContext(adapter, buildAccount());

      expect(outcome.error).toBeNull();
      expect(baseLinkAccount).toHaveBeenCalledOnce();
      expect(mocks.transaction).not.toHaveBeenCalled();
    });
  });

  describe("createUser", () => {
    it("creates the user and its account through the bootstrap service and returns the final row", async () => {
      mocks.createUserWithBootstrap.mockResolvedValue({
        ok: true,
        user: adminRow,
        firstUser: true,
      });
      const baseCreateUser = vi.fn();
      const adapter = encryptingAdapter({ createUser: baseCreateUser });

      const user = await runWithOAuthBootstrapContext(async () => {
        setPendingOAuthAccount(pendingAccount());
        return adapter.createUser?.(profileUser());
      });

      expect(mocks.createUserWithBootstrap).toHaveBeenCalledWith({
        email: "octo@example.com",
        name: "Octo Cat",
        image: "https://avatars.githubusercontent.com/u/1",
        account: pendingAccount(),
      });
      expect(user).toBe(adminRow);
      expect(user).toMatchObject({ role: "ADMIN", isSuperAdmin: true });
      expect(user?.emailVerified).toBeInstanceOf(Date);
      expect(baseCreateUser).not.toHaveBeenCalled();
    });

    it("consumes the pending account", async () => {
      mocks.createUserWithBootstrap.mockResolvedValue({
        ok: true,
        user: adminRow,
        firstUser: true,
      });
      const adapter = encryptingAdapter({});

      const leftover = await runWithOAuthBootstrapContext(async () => {
        setPendingOAuthAccount(pendingAccount());
        await adapter.createUser?.(profileUser());
        return takePendingOAuthAccount();
      });

      expect(leftover).toBeNull();
    });

    it("marks the request refused and throws when registration is closed", async () => {
      mocks.createUserWithBootstrap.mockResolvedValue({
        ok: false,
        reason: "SIGNUP_CLOSED",
      });
      const adapter = encryptingAdapter({});

      const outcome = await runWithOAuthBootstrapContext(async () => {
        setPendingOAuthAccount(pendingAccount());
        const error = await Promise.resolve(adapter.createUser?.(profileUser())).then(
          () => null,
          (thrown: unknown) => thrown
        );
        return { error, refusal: getOAuthRefusal() };
      });

      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toMatch(/SIGNUP_CLOSED/);
      expect(outcome.refusal).toBe("signup_closed");
    });

    it("throws on a taken email without marking a signup_closed refusal", async () => {
      mocks.createUserWithBootstrap.mockResolvedValue({
        ok: false,
        reason: "EMAIL_TAKEN",
      });
      const adapter = encryptingAdapter({});

      const outcome = await runWithOAuthBootstrapContext(async () => {
        setPendingOAuthAccount(pendingAccount());
        const error = await Promise.resolve(adapter.createUser?.(profileUser())).then(
          () => null,
          (thrown: unknown) => thrown
        );
        return { error, refusal: getOAuthRefusal() };
      });

      expect((outcome.error as Error).message).toMatch(/EMAIL_TAKEN/);
      expect(outcome.refusal).toBeNull();
    });

    it("fails closed without a pending account, before touching the database", async () => {
      const adapter = encryptingAdapter({});

      await expect(
        runWithOAuthBootstrapContext(async () => adapter.createUser?.(profileUser()))
      ).rejects.toThrow(/pending OAuth account/);
      await expect(adapter.createUser?.(profileUser())).rejects.toThrow(
        /pending OAuth account/
      );

      expect(mocks.createUserWithBootstrap).not.toHaveBeenCalled();
      expect(mocks.logAuth).toHaveBeenCalledWith(
        "oauth_create_user_refused",
        expect.objectContaining({ reason: "no_pending_account" })
      );
    });

    it("fails closed without an email", async () => {
      const adapter = encryptingAdapter({});

      await expect(
        runWithOAuthBootstrapContext(async () => {
          setPendingOAuthAccount(pendingAccount());
          return adapter.createUser?.(profileUser({ email: "" }));
        })
      ).rejects.toThrow(/email/);

      expect(mocks.createUserWithBootstrap).not.toHaveBeenCalled();
    });
  });

  it("delegates all other adapter methods unchanged", () => {
    const getUser = vi.fn();
    const getUserByEmail = vi.fn();
    const getUserByAccount = vi.fn();
    const createUser = vi.fn();
    const base: Adapter = {
      getUser,
      getUserByEmail,
      getUserByAccount,
      createUser,
      linkAccount: vi.fn(),
    };

    const adapter = encryptingAdapter(base);

    expect(adapter.getUser).toBe(getUser);
    expect(adapter.getUserByEmail).toBe(getUserByEmail);
    expect(adapter.getUserByAccount).not.toBe(getUserByAccount);
    expect(adapter.linkAccount).not.toBe(base.linkAccount);
    expect(adapter.createUser).not.toBe(createUser);
  });
});

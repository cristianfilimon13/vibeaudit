import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockAccountFindMany = vi.hoisted(() => vi.fn());
const mockLockUserRow = vi.hoisted(() => vi.fn());
const mockApplyCredentialChange = vi.hoisted(() => vi.fn());
const mockIsGithubAppEnabled = vi.hoisted(() => vi.fn());

// A disconnect locks the user row, reads and writes on the transaction client.
const TX = vi.hoisted(() => ({
  user: {
    findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
  },
  account: {
    findMany: (...args: unknown[]) => mockAccountFindMany(...args),
  },
  $queryRaw: (...args: unknown[]) => mockLockUserRow(...args),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: TX.user,
    account: TX.account,
    $transaction: (run: (tx: typeof TX) => Promise<unknown>) => run(TX),
  },
}));

// The write and its session-version increment have their own tests
// (credential-change.test.ts); here a disconnect must hand the change to it.
vi.mock("@/lib/auth/credential-change", () => ({
  applyCredentialChangeInTx: (...args: unknown[]) => mockApplyCredentialChange(...args),
}));

vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  isGithubAppEnabled: mockIsGithubAppEnabled,
}));

import {
  disconnectAccount,
  LastProviderError,
  listConnectedAccounts,
  UnknownProviderError,
} from "@/lib/auth/connected-accounts";

const VERIFIED_AT = new Date("2026-05-01T00:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  mockUserFindUnique.mockResolvedValue({
    password: "hash",
    emailVerified: VERIFIED_AT,
  });
  mockAccountFindMany.mockResolvedValue([{ provider: "github" }]);
  mockIsGithubAppEnabled.mockReturnValue(true);
  mockApplyCredentialChange.mockResolvedValue(undefined);
  mockLockUserRow.mockResolvedValue([{ id: "user-1" }]);
});

describe("connected accounts", () => {
  it("lists all providers with disconnect state and no last-sign-in field", async () => {
    await expect(listConnectedAccounts("user-1")).resolves.toEqual([
      { provider: "credentials", connected: true, canDisconnect: true },
      { provider: "github", connected: true, canDisconnect: true },
    ]);
    expect(mockUserFindUnique).toHaveBeenCalledWith({
      where: { id: "user-1" },
      select: { password: true, emailVerified: true },
    });
    expect(mockAccountFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-1", provider: "github" },
        take: 10,
      })
    );
  });

  it("rejects providers outside credentials and GitHub", async () => {
    await expect(disconnectAccount("user-1", "gitlab")).rejects.toBeInstanceOf(
      UnknownProviderError
    );
    expect(mockApplyCredentialChange).not.toHaveBeenCalled();
  });

  it("disconnects GitHub only when credentials are also set", async () => {
    mockAccountFindMany.mockResolvedValueOnce([{ provider: "github" }]);

    await expect(disconnectAccount("user-1", "github")).resolves.toEqual({
      disconnected: true,
    });

    expect(mockApplyCredentialChange).toHaveBeenCalledTimes(1);
    expect(mockApplyCredentialChange).toHaveBeenCalledWith(TX, "user-1", {
      kind: "unlink_account",
      provider: "github",
    });
  });

  it("refuses to disconnect the only credentials provider", async () => {
    mockAccountFindMany.mockResolvedValueOnce([]);

    await expect(disconnectAccount("user-1", "credentials")).rejects.toBeInstanceOf(
      LastProviderError
    );
    expect(mockApplyCredentialChange).not.toHaveBeenCalled();
  });

  it("clears password when disconnecting credentials with OAuth still present", async () => {
    await expect(disconnectAccount("user-1", "credentials")).resolves.toEqual({
      disconnected: true,
    });

    expect(mockApplyCredentialChange).toHaveBeenCalledTimes(1);
    expect(mockApplyCredentialChange).toHaveBeenCalledWith(TX, "user-1", {
      kind: "remove_password",
    });
  });

  it("lets a failed credential write reject, so the route answers an error", async () => {
    const failure = new Error("connection lost");
    mockApplyCredentialChange.mockRejectedValue(failure);

    await expect(disconnectAccount("user-1", "github")).rejects.toBe(failure);
  });

  it("returns disconnected: false for a provider that is not linked", async () => {
    mockAccountFindMany.mockResolvedValueOnce([]);

    await expect(disconnectAccount("user-1", "github")).resolves.toEqual({
      disconnected: false,
    });
    expect(mockApplyCredentialChange).not.toHaveBeenCalled();
  });

  describe("GitHub linked while the GitHub App is off", () => {
    beforeEach(() => {
      mockIsGithubAppEnabled.mockReturnValue(false);
    });

    it("keeps credentials and lets GitHub go", async () => {
      await expect(listConnectedAccounts("user-1")).resolves.toEqual([
        { provider: "credentials", connected: true, canDisconnect: false },
        { provider: "github", connected: true, canDisconnect: true },
      ]);
    });

    it("refuses to clear the password, the only usable method", async () => {
      await expect(
        disconnectAccount("user-1", "credentials")
      ).rejects.toBeInstanceOf(LastProviderError);
      expect(mockApplyCredentialChange).not.toHaveBeenCalled();
    });

    it("disconnects GitHub", async () => {
      await expect(disconnectAccount("user-1", "github")).resolves.toEqual({
        disconnected: true,
      });
      expect(mockApplyCredentialChange).toHaveBeenCalledWith(TX, "user-1", {
        kind: "unlink_account",
        provider: "github",
      });
    });
  });

  describe("password with an unverified email and GitHub linked, App on", () => {
    beforeEach(() => {
      mockUserFindUnique.mockResolvedValue({
        password: "hash",
        emailVerified: null,
      });
    });

    it("keeps GitHub, the only usable method", async () => {
      await expect(listConnectedAccounts("user-1")).resolves.toEqual([
        { provider: "credentials", connected: true, canDisconnect: true },
        { provider: "github", connected: true, canDisconnect: false },
      ]);
    });

    it("refuses to disconnect GitHub", async () => {
      await expect(disconnectAccount("user-1", "github")).rejects.toBeInstanceOf(
        LastProviderError
      );
      expect(mockApplyCredentialChange).not.toHaveBeenCalled();
    });
  });

  it("allows no disconnect when no linked method is usable", async () => {
    mockUserFindUnique.mockResolvedValue({ password: "hash", emailVerified: null });
    mockIsGithubAppEnabled.mockReturnValue(false);

    await expect(listConnectedAccounts("user-1")).resolves.toEqual([
      { provider: "credentials", connected: true, canDisconnect: false },
      { provider: "github", connected: true, canDisconnect: false },
    ]);
    await expect(disconnectAccount("user-1", "github")).rejects.toBeInstanceOf(
      LastProviderError
    );
    expect(mockApplyCredentialChange).not.toHaveBeenCalled();
  });
});

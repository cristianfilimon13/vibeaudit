import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Prisma } from "@/generated/prisma";

const mockUserUpdate = vi.hoisted(() => vi.fn());
const mockAccountDeleteMany = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

// The client inside a transaction. The writes run only here: the top-level
// client has no `user` or `account`, so a write outside the transaction fails.
const TX = vi.hoisted(
  () =>
    ({
      user: { update: (...args: unknown[]) => mockUserUpdate(...args) },
      account: { deleteMany: (...args: unknown[]) => mockAccountDeleteMany(...args) },
    }) as unknown as Prisma.TransactionClient
);

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

import {
  applyCredentialChange,
  applyCredentialChangeInTx,
} from "@/lib/auth/credential-change";

beforeEach(() => {
  vi.clearAllMocks();
  mockUserUpdate.mockResolvedValue({});
  mockAccountDeleteMany.mockResolvedValue({ count: 1 });
  mockTransaction.mockImplementation(
    (run: (tx: Prisma.TransactionClient) => Promise<unknown>) => run(TX)
  );
});

describe("applyCredentialChange", () => {
  it("sets a password and increments the session version in one user update", async () => {
    await applyCredentialChange("user-1", {
      kind: "set_password",
      passwordHash: "$2a$12$hash",
      markEmailVerified: false,
    });

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { password: "$2a$12$hash", sessionVersion: { increment: 1 } },
    });
    expect(mockAccountDeleteMany).not.toHaveBeenCalled();
  });

  it("marks the email verified in the same update when asked", async () => {
    const before = Date.now();

    await applyCredentialChange("user-1", {
      kind: "set_password",
      passwordHash: "$2a$12$hash",
      markEmailVerified: true,
    });

    expect(mockUserUpdate).toHaveBeenCalledTimes(1);
    const [{ data }] = mockUserUpdate.mock.calls[0] as [
      { data: { emailVerified: Date } },
    ];
    expect(data).toEqual({
      password: "$2a$12$hash",
      emailVerified: expect.any(Date),
      sessionVersion: { increment: 1 },
    });
    expect(data.emailVerified.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("removes the password and increments the session version in one user update", async () => {
    await applyCredentialChange("user-1", { kind: "remove_password" });

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { password: null, sessionVersion: { increment: 1 } },
    });
    expect(mockAccountDeleteMany).not.toHaveBeenCalled();
  });

  it("unlinks an account and increments the session version in one transaction", async () => {
    await applyCredentialChange("user-1", {
      kind: "unlink_account",
      provider: "github",
    });

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockAccountDeleteMany).toHaveBeenCalledTimes(1);
    expect(mockAccountDeleteMany).toHaveBeenCalledWith({
      where: { userId: "user-1", provider: "github" },
    });
    expect(mockUserUpdate).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { sessionVersion: { increment: 1 } },
    });
    expect(mockAccountDeleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      mockUserUpdate.mock.invocationCallOrder[0] ?? 0
    );
  });

  it("lets a failed write reject", async () => {
    const failure = new Error("connection lost");
    mockUserUpdate.mockRejectedValue(failure);

    await expect(
      applyCredentialChange("user-1", { kind: "remove_password" })
    ).rejects.toBe(failure);
  });

  it("lets a failed unlink transaction reject", async () => {
    const failure = new Error("serialization failure");
    mockTransaction.mockRejectedValue(failure);

    await expect(
      applyCredentialChange("user-1", { kind: "unlink_account", provider: "github" })
    ).rejects.toBe(failure);
  });
});

describe("applyCredentialChangeInTx", () => {
  it("writes on the caller's transaction client and opens no transaction of its own", async () => {
    await applyCredentialChangeInTx(TX, "user-1", {
      kind: "unlink_account",
      provider: "github",
    });

    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockAccountDeleteMany).toHaveBeenCalledWith({
      where: { userId: "user-1", provider: "github" },
    });
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { sessionVersion: { increment: 1 } },
    });
  });
});

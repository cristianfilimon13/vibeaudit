import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { apiCall: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockUserUpdate = vi.hoisted(() => vi.fn());
const mockAccountFindMany = vi.hoisted(() => vi.fn());
const mockAccountDeleteMany = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
const mockLockUserRow = vi.hoisted(() => vi.fn());

// A disconnect locks the user row, then reads and writes on the transaction
// client.
const TX = vi.hoisted(() => ({
  user: {
    findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    update: (...args: unknown[]) => mockUserUpdate(...args),
  },
  account: {
    findMany: (...args: unknown[]) => mockAccountFindMany(...args),
    deleteMany: (...args: unknown[]) => mockAccountDeleteMany(...args),
  },
  $queryRaw: (...args: unknown[]) => mockLockUserRow(...args),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: TX.user,
    account: TX.account,
    // The check, the unlink and its session-version increment commit together.
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

const SESSION_VERSION_BUMP = {
  where: { id: "user-1" },
  data: { sessionVersion: { increment: 1 } },
};

const mockIsGithubAppEnabled = vi.hoisted(() => vi.fn());

vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  isGithubAppEnabled: mockIsGithubAppEnabled,
}));

import { DELETE } from "@/app/api/auth/connected-accounts/[provider]/route";
import { GET } from "@/app/api/auth/connected-accounts/route";

const session = { user: { id: "user-1" } };

function deleteProvider(provider: string) {
  return DELETE(new NextRequest("http://localhost"), {
    params: Promise.resolve({ provider }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockUserFindUnique.mockResolvedValue({
    password: "hash",
    emailVerified: new Date("2026-05-01T00:00:00.000Z"),
  });
  mockAccountFindMany.mockResolvedValue([{ provider: "github" }]);
  mockIsGithubAppEnabled.mockReturnValue(true);
  mockUserUpdate.mockResolvedValue({});
  mockAccountDeleteMany.mockResolvedValue({ count: 1 });
  mockLockUserRow.mockResolvedValue([{ id: "user-1" }]);
  mockTransaction.mockImplementation((run: (tx: typeof TX) => Promise<unknown>) =>
    run(TX)
  );
});

describe("GET /api/auth/connected-accounts", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET();

    expect(res.status).toBe(401);
    expect(mockUserFindUnique).not.toHaveBeenCalled();
    expect(mockAccountFindMany).not.toHaveBeenCalled();
  });

  it("returns connected accounts for the signed-in user, without lastSignedInAt", async () => {
    const res = await GET();

    expect(res.status).toBe(200);
    const body = (await res.json()) as { accounts: Record<string, unknown>[] };
    expect(body).toEqual({
      accounts: [
        { provider: "credentials", connected: true, canDisconnect: true },
        { provider: "github", connected: true, canDisconnect: true },
      ],
    });
    for (const account of body.accounts) {
      expect(account).not.toHaveProperty("lastSignedInAt");
    }
    expect(mockUserFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "user-1" } })
    );
    expect(mockAccountFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-1", provider: "github" } })
    );
  });

  it("keeps credentials when GitHub is linked but the GitHub App is off", async () => {
    mockIsGithubAppEnabled.mockReturnValue(false);

    const res = await GET();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accounts: [
        { provider: "credentials", connected: true, canDisconnect: false },
        { provider: "github", connected: true, canDisconnect: true },
      ],
    });
  });

  it("keeps GitHub when the password email is unverified", async () => {
    mockUserFindUnique.mockResolvedValue({ password: "hash", emailVerified: null });

    const res = await GET();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accounts: [
        { provider: "credentials", connected: true, canDisconnect: true },
        { provider: "github", connected: true, canDisconnect: false },
      ],
    });
  });
});

describe("DELETE /api/auth/connected-accounts/[provider]", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await deleteProvider("github");

    expect(res.status).toBe(401);
    expect(mockAccountDeleteMany).not.toHaveBeenCalled();
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it("returns last_provider when the provider is the only sign-in method", async () => {
    mockAccountFindMany.mockResolvedValue([]);

    const res = await deleteProvider("credentials");

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "last_provider" });
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it("disconnects GitHub independently of GitHub App installations", async () => {
    const res = await deleteProvider("github");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ disconnected: true });
    expect(mockAccountDeleteMany).toHaveBeenCalledWith({
      where: { userId: "user-1", provider: "github" },
    });
    expect(mockUserUpdate).toHaveBeenCalledWith(SESSION_VERSION_BUMP);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });

  it("removes the password and raises the session version in one update", async () => {
    const res = await deleteProvider("credentials");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ disconnected: true });
    expect(mockUserUpdate).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { password: null, sessionVersion: { increment: 1 } },
    });
  });

  it("rejects unknown providers before disconnecting", async () => {
    const res = await deleteProvider("facebook");

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_provider" });
    expect(mockUserFindUnique).not.toHaveBeenCalled();
    expect(mockAccountDeleteMany).not.toHaveBeenCalled();
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  describe("GitHub linked while the GitHub App is off", () => {
    beforeEach(() => {
      mockIsGithubAppEnabled.mockReturnValue(false);
    });

    it("refuses to disconnect credentials and keeps the password", async () => {
      const res = await deleteProvider("credentials");

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "last_provider" });
      expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it("disconnects GitHub", async () => {
      const res = await deleteProvider("github");

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ disconnected: true });
      expect(mockAccountDeleteMany).toHaveBeenCalledWith({
        where: { userId: "user-1", provider: "github" },
      });
      expect(mockUserUpdate).toHaveBeenCalledWith(SESSION_VERSION_BUMP);
    });
  });

  it("refuses to disconnect GitHub when the password email is unverified", async () => {
    mockUserFindUnique.mockResolvedValue({ password: "hash", emailVerified: null });

    const res = await deleteProvider("github");

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "last_provider" });
    expect(mockAccountDeleteMany).not.toHaveBeenCalled();
  });
});

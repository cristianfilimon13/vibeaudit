import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

const mockInstallationFindMany = vi.hoisted(() => vi.fn());
const mockInstallationFindFirst = vi.hoisted(() => vi.fn());
const mockInstallationUpdate = vi.hoisted(() => vi.fn());
const mockProjectCount = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    githubInstallation: {
      findMany: (...args: unknown[]) => mockInstallationFindMany(...args),
      findFirst: (...args: unknown[]) => mockInstallationFindFirst(...args),
      update: (...args: unknown[]) => mockInstallationUpdate(...args),
    },
    project: {
      count: (...args: unknown[]) => mockProjectCount(...args),
    },
  },
}));

const mockReconcileInstallationsForUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/installation-sync", () => ({
  reconcileInstallationsForUser: (...args: unknown[]) =>
    mockReconcileInstallationsForUser(...args),
}));

const mockGetGithubAccountState = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/user-token", () => ({
  getGithubAccountState: (...args: unknown[]) => mockGetGithubAccountState(...args),
}));

const mockIsGithubAppEnabled = vi.hoisted(() => vi.fn());
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  isGithubAppEnabled: mockIsGithubAppEnabled,
}));

const mockLog = vi.hoisted(() => ({
  apiCall: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({ log: mockLog }));

import { GET } from "@/app/api/integrations/github/installations/route";
import { POST } from "@/app/api/integrations/github/installations/sync/route";
import { DELETE } from "@/app/api/integrations/github/installations/[id]/route";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";

const SYNCED_AT = new Date("2026-12-01T10:00:00.000Z");

const localRow = {
  id: "inst-1",
  installationId: 111n,
  accountId: 501n,
  accountLogin: "acme",
  repositoriesSyncedAt: SYNCED_AT,
};
const syncedRow = {
  id: "synced-1",
  installationId: 222n,
  accountId: 502n,
  accountLogin: "octocat",
  repositoriesSyncedAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ user: { id: "user-1" } });
  mockIsGithubAppEnabled.mockReturnValue(true);
  mockGetGithubAccountState.mockResolvedValue("linked");
  mockInstallationFindMany.mockResolvedValue([localRow]);
  mockInstallationFindFirst.mockResolvedValue({ id: "inst-1" });
  mockInstallationUpdate.mockResolvedValue({});
  mockProjectCount.mockResolvedValue(0);
  mockReconcileInstallationsForUser.mockResolvedValue({
    ok: true,
    installations: [syncedRow],
    skippedOwnedByOther: 2,
  });
});

describe("GET /api/integrations/github/installations", () => {
  it("lists only the signed-in user's installations with take 100", async () => {
    const res = await GET();

    expect(res.status).toBe(200);
    expect(mockInstallationFindMany).toHaveBeenCalledWith({
      where: { userId: "user-1", deletedAt: null },
      orderBy: { createdAt: "asc" },
      take: 100,
    });
  });

  it("answers the local rows with the GitHub account state and no skipped count when it does not reconcile", async () => {
    mockGetGithubAccountState.mockResolvedValueOnce("reauth_required");

    const res = await GET();
    const body = await res.json();

    expect(body).toEqual({
      installations: [
        {
          id: "inst-1",
          installationId: "111",
          accountId: "501",
          accountLogin: "acme",
          repositoriesSyncedAt: "2026-12-01T10:00:00.000Z",
        },
      ],
      githubAccount: "reauth_required",
      skippedOwnedByOther: 0,
    });
    expect(mockGetGithubAccountState).toHaveBeenCalledWith("user-1");
    expect(mockReconcileInstallationsForUser).not.toHaveBeenCalled();
  });

  it("lazily reconciles when the local list is empty and reports the skipped installations", async () => {
    mockInstallationFindMany.mockResolvedValueOnce([]);

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mockReconcileInstallationsForUser).toHaveBeenCalledWith("user-1");
    expect(body).toEqual({
      installations: [
        {
          id: "synced-1",
          installationId: "222",
          accountId: "502",
          accountLogin: "octocat",
          repositoriesSyncedAt: null,
        },
      ],
      githubAccount: "linked",
      skippedOwnedByOther: 2,
    });
  });

  it.each([
    ["github_not_linked", "not_linked"],
    ["github_reauth_required", "reauth_required"],
  ] as const)(
    "stays 200 with the local list when the reconcile answers %s",
    async (reason, githubAccount) => {
      mockInstallationFindMany.mockResolvedValueOnce([]);
      mockReconcileInstallationsForUser.mockResolvedValueOnce({ ok: false, reason });

      const res = await GET();
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ installations: [], githubAccount, skippedOwnedByOther: 0 });
    }
  );

  it("stays 200 with the local list and logs a warning when GitHub is unavailable", async () => {
    mockInstallationFindMany.mockResolvedValueOnce([]);
    mockReconcileInstallationsForUser.mockRejectedValueOnce(
      new GithubUnavailableError("GitHub did not answer within 15000 ms")
    );

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ installations: [], githubAccount: "linked", skippedOwnedByOther: 0 });
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ userId: "user-1" })
    );
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it("answers 500 when the reconcile fails for another reason", async () => {
    mockInstallationFindMany.mockResolvedValueOnce([]);
    mockReconcileInstallationsForUser.mockRejectedValueOnce(new Error("database is down"));

    const res = await GET();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
  });

  it("with the App off and no local rows returns an empty list without GitHub calls", async () => {
    mockIsGithubAppEnabled.mockReturnValue(false);
    mockGetGithubAccountState.mockResolvedValueOnce("not_linked");
    mockInstallationFindMany.mockResolvedValueOnce([]);

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ installations: [], githubAccount: "not_linked", skippedOwnedByOther: 0 });
    expect(mockReconcileInstallationsForUser).not.toHaveBeenCalled();
  });

  it("with the App off returns only the local rows", async () => {
    mockIsGithubAppEnabled.mockReturnValue(false);

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.installations).toEqual([
      expect.objectContaining({ id: "inst-1", installationId: "111" }),
    ]);
    expect(mockReconcileInstallationsForUser).not.toHaveBeenCalled();
  });
});

describe("POST /api/integrations/github/installations/sync", () => {
  it("returns the reconciled list and the skipped count", async () => {
    const res = await POST();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mockReconcileInstallationsForUser).toHaveBeenCalledWith("user-1");
    expect(body).toEqual({
      installations: [
        {
          id: "synced-1",
          installationId: "222",
          accountId: "502",
          accountLogin: "octocat",
          repositoriesSyncedAt: null,
        },
      ],
      skippedOwnedByOther: 2,
    });
  });

  it.each(["github_not_linked", "github_reauth_required"] as const)(
    "answers 409 %s when the user's GitHub token cannot be used",
    async (reason) => {
      mockReconcileInstallationsForUser.mockResolvedValueOnce({ ok: false, reason });

      const res = await POST();

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: reason });
    }
  );

  it("answers 503 github_unavailable when GitHub cannot answer", async () => {
    mockReconcileInstallationsForUser.mockRejectedValueOnce(
      new GithubUnavailableError("GitHub did not answer within 15000 ms")
    );

    const res = await POST();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "github_unavailable" });
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it("answers 500 for any other failure", async () => {
    mockReconcileInstallationsForUser.mockRejectedValueOnce(new Error("database is down"));

    const res = await POST();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
  });

  it("answers 401 without a session and does not reconcile", async () => {
    mockAuth.mockResolvedValueOnce(null);

    const res = await POST();

    expect(res.status).toBe(401);
    expect(mockReconcileInstallationsForUser).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/integrations/github/installations/[id]", () => {
  it("refuses active linked projects", async () => {
    mockProjectCount.mockResolvedValueOnce(2);

    const res = await DELETE(new NextRequest("http://localhost"), {
      params: Promise.resolve({ id: "inst-1" }),
    });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.error).toBe("installation_has_active_projects");
  });

  it("counts only the user's own active projects on the installation", async () => {
    await DELETE(new NextRequest("http://localhost"), {
      params: Promise.resolve({ id: "inst-1" }),
    });

    expect(mockProjectCount).toHaveBeenCalledWith({
      where: {
        installationId: "inst-1",
        userId: "user-1",
        deletedAt: null,
        disconnectedAt: null,
      },
    });
  });

  it("soft-deletes installations owned by the user", async () => {
    const res = await DELETE(new NextRequest("http://localhost"), {
      params: Promise.resolve({ id: "inst-1" }),
    });

    expect(res.status).toBe(200);
    expect(mockInstallationFindFirst).toHaveBeenCalledWith({
      where: { id: "inst-1", userId: "user-1", deletedAt: null },
      select: { id: true },
    });
    expect(mockInstallationUpdate).toHaveBeenCalledWith({
      where: { id: "inst-1" },
      data: { deletedAt: expect.any(Date) },
    });
  });
});

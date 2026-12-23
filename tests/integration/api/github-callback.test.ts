import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { encryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import { GITHUB_USER_TOKEN, stubGithub } from "@tests/helpers/github-fetch-stub";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

// Every write is a spy: the callback itself never writes a row. The only claim
// path is the reconcile, which this file mocks, except where a case runs the
// real one over a stubbed GitHub.
const mockInstallationFindUnique = vi.hoisted(() => vi.fn());
const mockInstallationWrite = vi.hoisted(() => vi.fn());
const mockAccountFindUnique = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    account: {
      findUnique: (...args: unknown[]) => mockAccountFindUnique(...args),
    },
    githubInstallation: {
      findUnique: (...args: unknown[]) => mockInstallationFindUnique(...args),
      upsert: (...args: unknown[]) => mockInstallationWrite("upsert", ...args),
      create: (...args: unknown[]) => mockInstallationWrite("create", ...args),
      createMany: (...args: unknown[]) => mockInstallationWrite("createMany", ...args),
      update: (...args: unknown[]) => mockInstallationWrite("update", ...args),
      updateMany: (...args: unknown[]) => mockInstallationWrite("updateMany", ...args),
    },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

const mockReconcile = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/installation-sync", () => ({
  reconcileInstallationsForUser: (...args: unknown[]) => mockReconcile(...args),
}));

vi.mock("@/lib/notifications/send-source-disconnected-email", () => ({
  sendSourceDisconnectedEmail: vi.fn(),
}));

// The App JWT says only that an installation exists, not that the caller sees
// it. The callback must not use it as proof.
const mockAppRequest = vi.hoisted(() => vi.fn());
const mockWithInstallationAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/app-client", () => ({
  getAppOctokit: () => ({ request: mockAppRequest }),
  withInstallationAuth: (...args: unknown[]) => mockWithInstallationAuth(...args),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn() },
}));

import { GET } from "@/app/api/integrations/github/callback/route";

// The URL users open. Behind a reverse proxy the request reaches the app on an
// internal address, which must never appear in a redirect.
const INSTANCE_URL = "https://audit.example.com";
const REQUEST_ORIGIN = "http://internal:3000";
const ORIGINAL_AUTH_URL = process.env.AUTH_URL;

const USER_INSTALLATIONS_URL = "https://api.github.com/user/installations?per_page=100";

function req(params: Record<string, string>) {
  const search = new URLSearchParams(params).toString();
  return new NextRequest(`${REQUEST_ORIGIN}/api/integrations/github/callback?${search}`);
}

function settingsNotice(code: string) {
  return `${INSTANCE_URL}/settings?github=${code}#integrations`;
}

function liveRow(userId: string) {
  return { userId, deletedAt: null };
}

/** What the reconcile returns when the user's token lists these installations. */
function reconciledWithVisible(visibleInstallationIds: bigint[]) {
  return { ok: true, installations: [], skippedOwnedByOther: 0, visibleInstallationIds };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUTH_URL = INSTANCE_URL;
  mockAuth.mockResolvedValue({ user: { id: "user-1" } });
  mockReconcile.mockResolvedValue(reconciledWithVisible([123n]));
  mockInstallationFindUnique.mockResolvedValue(liveRow("user-1"));
  mockAppRequest.mockResolvedValue({
    data: { account: { id: 501, login: "acme", type: "Organization" } },
  });
  mockWithInstallationAuth.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (ORIGINAL_AUTH_URL === undefined) {
    delete process.env.AUTH_URL;
  } else {
    process.env.AUTH_URL = ORIGINAL_AUTH_URL;
  }
});

function expectNoWriteAndNoAppCall() {
  expect(mockInstallationWrite).not.toHaveBeenCalled();
  expect(mockAppRequest).not.toHaveBeenCalled();
  expect(mockWithInstallationAuth).not.toHaveBeenCalled();
}

describe("GET /api/integrations/github/callback", () => {
  it("reconciles with the user's token and redirects to state when the user owns the live row", async () => {
    const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`${INSTANCE_URL}/projects/new`);
    expect(mockReconcile).toHaveBeenCalledWith("user-1");
    expect(mockInstallationFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { installationId: 123n } })
    );
    expectNoWriteAndNoAppCall();
  });

  it("goes to the dashboard when there is no state", async () => {
    const res = await GET(req({ installation_id: "123" }));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`${INSTANCE_URL}/dashboard`);
  });

  it("refuses an installation the user's token does not see, and creates no row", async () => {
    mockReconcile.mockResolvedValueOnce(reconciledWithVisible([]));
    mockInstallationFindUnique.mockResolvedValueOnce(null);

    const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(settingsNotice("installation_not_visible"));
    expectNoWriteAndNoAppCall();
  });

  it("refuses the user's own row when the reconcile left it soft-deleted", async () => {
    mockInstallationFindUnique.mockResolvedValueOnce({
      userId: "user-1",
      deletedAt: new Date("2026-12-01T00:00:00Z"),
    });

    const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

    expect(res.headers.get("location")).toBe(settingsNotice("installation_not_visible"));
    expectNoWriteAndNoAppCall();
  });

  it("refuses the installation of another user that the user's token sees, and leaves the row unchanged", async () => {
    mockAuth.mockResolvedValue({ user: { id: "user-b" } });
    mockInstallationFindUnique.mockResolvedValueOnce(liveRow("user-a"));

    const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(settingsNotice("installation_owned"));
    expect(mockReconcile).toHaveBeenCalledWith("user-b");
    expectNoWriteAndNoAppCall();
  });

  it("refuses a soft-deleted row of another user that the user's token sees: it stays with its owner", async () => {
    mockAuth.mockResolvedValue({ user: { id: "user-b" } });
    mockInstallationFindUnique.mockResolvedValueOnce({
      userId: "user-a",
      deletedAt: new Date("2026-12-01T00:00:00Z"),
    });

    const res = await GET(req({ installation_id: "123" }));

    expect(res.headers.get("location")).toBe(settingsNotice("installation_owned"));
    expectNoWriteAndNoAppCall();
  });

  it.each(["github_not_linked", "github_reauth_required"])(
    "redirects to Settings with %s when the user's token cannot be used",
    async (reason) => {
      mockReconcile.mockResolvedValueOnce({ ok: false, reason });

      const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe(settingsNotice(reason));
      expect(mockInstallationFindUnique).not.toHaveBeenCalled();
      expectNoWriteAndNoAppCall();
    }
  );

  it("redirects to Settings with installation_not_visible when GitHub refuses the installation list", async () => {
    mockReconcile.mockResolvedValueOnce({ ok: false, reason: "github_access_lost" });

    const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(settingsNotice("installation_not_visible"));
    expect(mockInstallationFindUnique).not.toHaveBeenCalled();
    expectNoWriteAndNoAppCall();
  });

  it("redirects to Settings with github_unavailable when GitHub cannot answer", async () => {
    mockReconcile.mockRejectedValueOnce(new GithubUnavailableError("GitHub did not answer"));

    const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(settingsNotice("github_unavailable"));
    expect(mockInstallationFindUnique).not.toHaveBeenCalled();
    expectNoWriteAndNoAppCall();
  });

  it("answers 500 for an unexpected error", async () => {
    mockReconcile.mockRejectedValueOnce(new Error("database is down"));

    const res = await GET(req({ installation_id: "123" }));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: "Internal server error" });
  });

  it("returns 400 for a missing installation id", async () => {
    const res = await GET(req({ state: "/dashboard" }));

    expect(res.status).toBe(400);
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it("returns 401 without a session", async () => {
    mockAuth.mockResolvedValue(null);

    const res = await GET(req({ installation_id: "123" }));

    expect(res.status).toBe(401);
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  describe("redirect base", () => {
    it("sends a refusal to the instance URL, not to the Host of the request", async () => {
      mockInstallationFindUnique.mockResolvedValueOnce(null);

      const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

      const location = res.headers.get("location") ?? "";
      expect(location.startsWith(`${INSTANCE_URL}/`)).toBe(true);
      expect(location).not.toContain("internal:3000");
    });

    it("sends a success to the instance URL, not to the Host of the request", async () => {
      const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

      const location = res.headers.get("location") ?? "";
      expect(location.startsWith(`${INSTANCE_URL}/`)).toBe(true);
      expect(location).not.toContain("internal:3000");
    });

    it("takes NEXT_PUBLIC_APP_URL when AUTH_URL is not set", async () => {
      delete process.env.AUTH_URL;
      vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://public.example.com");

      const res = await GET(req({ installation_id: "123" }));

      expect(res.headers.get("location")).toBe("https://public.example.com/dashboard");
    });
  });

  describe("an id the user cannot claim", () => {
    it("gives an unknown id and an id of another user that the token does not see the same answer", async () => {
      mockAuth.mockResolvedValue({ user: { id: "user-b" } });
      mockReconcile.mockResolvedValue(reconciledWithVisible([]));

      mockInstallationFindUnique.mockResolvedValueOnce(null);
      const unknown = await GET(req({ installation_id: "999" }));
      mockInstallationFindUnique.mockResolvedValueOnce(liveRow("user-a"));
      const foreign = await GET(req({ installation_id: "123" }));

      expect(unknown.status).toBe(307);
      expect(foreign.status).toBe(307);
      expect(unknown.headers.get("location")).toBe(settingsNotice("installation_not_visible"));
      expect(foreign.headers.get("location")).toBe(settingsNotice("installation_not_visible"));
      expectNoWriteAndNoAppCall();
    });

    it("does not name the owner of a soft-deleted row of another user that the token does not see", async () => {
      mockAuth.mockResolvedValue({ user: { id: "user-b" } });
      mockReconcile.mockResolvedValueOnce(reconciledWithVisible([456n]));
      mockInstallationFindUnique.mockResolvedValueOnce({
        userId: "user-a",
        deletedAt: new Date("2026-12-01T00:00:00Z"),
      });

      const res = await GET(req({ installation_id: "123" }));

      expect(res.headers.get("location")).toBe(settingsNotice("installation_not_visible"));
      expectNoWriteAndNoAppCall();
    });

    it("says installation_owned only for an id of another user that the token sees", async () => {
      mockAuth.mockResolvedValue({ user: { id: "user-b" } });
      mockReconcile.mockResolvedValueOnce(reconciledWithVisible([456n, 123n]));
      mockInstallationFindUnique.mockResolvedValueOnce(liveRow("user-a"));

      const res = await GET(req({ installation_id: "123" }));

      expect(res.headers.get("location")).toBe(settingsNotice("installation_owned"));
      expectNoWriteAndNoAppCall();
    });

    it("refuses, not 500, when GitHub answers 404 to the user's installation list", async () => {
      const actual = await vi.importActual<typeof import("@/lib/github/installation-sync")>(
        "@/lib/github/installation-sync"
      );
      mockReconcile.mockImplementationOnce(actual.reconcileInstallationsForUser);
      mockAccountFindUnique.mockResolvedValue({
        id: "account-1",
        access_token: encryptOAuthToken(GITHUB_USER_TOKEN),
        expires_at: null,
      });
      const calls = stubGithub({
        user: { [USER_INSTALLATIONS_URL]: { status: 404, body: { message: "Not Found" } } },
      });

      const res = await GET(req({ installation_id: "123", state: "/projects/new" }));

      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe(settingsNotice("installation_not_visible"));
      expect(calls).toEqual([{ token: "user", url: USER_INSTALLATIONS_URL }]);
      expect(mockInstallationFindUnique).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
      expectNoWriteAndNoAppCall();
    });
  });

  describe("state", () => {
    it.each([
      "https://evil.example/x",
      "//evil.example",
      // The URL parser reads a backslash as a slash and drops a tab, LF or CR,
      // so each of these names another host.
      "/\\evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r/evil.example",
      "javascript:alert(document.domain)",
      // The internal address the request came in on is not the instance.
      `${REQUEST_ORIGIN}/projects/new`,
    ])("goes to the dashboard for a state that leaves this origin (%j)", async (state) => {
      const res = await GET(req({ installation_id: "123", state }));

      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe(`${INSTANCE_URL}/dashboard`);
    });

    it.each([
      ["/projects/new", "/projects/new"],
      ["/settings?tab=x#integrations", "/settings?tab=x#integrations"],
      [`${INSTANCE_URL}/projects/new`, "/projects/new"],
    ])("keeps a state on this origin (%j)", async (state, path) => {
      const res = await GET(req({ installation_id: "123", state }));

      expect(res.headers.get("location")).toBe(`${INSTANCE_URL}${path}`);
    });

    it("ignores state on a refusal", async () => {
      mockInstallationFindUnique.mockResolvedValueOnce(null);

      const res = await GET(req({ installation_id: "123", state: "https://evil.example/x" }));

      expect(res.headers.get("location")).toBe(settingsNotice("installation_not_visible"));
    });
  });
});

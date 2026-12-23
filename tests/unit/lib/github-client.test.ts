import { describe, it, expect, vi, beforeEach } from "vitest";

const requestMock = vi.fn();

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    request = requestMock;
  },
}));

const logMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  apiError: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({ log: logMock }));

describe("github client", () => {
  beforeEach(() => {
    requestMock.mockReset();
    for (const fn of Object.values(logMock)) fn.mockClear();
  });

  it("verifyConnection returns login + scopes on success", async () => {
    requestMock.mockResolvedValueOnce({
      data: { login: "octocat" },
      headers: { "x-oauth-scopes": "repo, read:user" },
    });

    const { verifyConnection } = await import("@/lib/github/client");
    const info = await verifyConnection("ghp_" + "a".repeat(40));

    expect(info.login).toBe("octocat");
    expect(info.scopes).toEqual(["repo", "read:user"]);
  });

  it("verifyConnection handles empty scopes header", async () => {
    requestMock.mockResolvedValueOnce({
      data: { login: "finegrained-user" },
      headers: {},
    });

    const { verifyConnection } = await import("@/lib/github/client");
    const info = await verifyConnection("github_pat_" + "x".repeat(50));
    expect(info.login).toBe("finegrained-user");
    expect(info.scopes).toEqual([]);
  });

  it("verifyConnection throws friendly error on 401", async () => {
    requestMock.mockRejectedValueOnce({ status: 401, message: "Bad creds" });
    const { verifyConnection } = await import("@/lib/github/client");
    await expect(verifyConnection("ghp_" + "x".repeat(40))).rejects.toThrow(
      /invalid or expired/
    );
  });

  it("verifyConnection throws friendly error on 403", async () => {
    requestMock.mockRejectedValueOnce({ status: 403 });
    const { verifyConnection } = await import("@/lib/github/client");
    await expect(verifyConnection("ghp_" + "x".repeat(40))).rejects.toThrow(
      /invalid or expired/
    );
  });

  it("verifyConnection throws generic error on other failures", async () => {
    requestMock.mockRejectedValueOnce({ status: 500 });
    const { verifyConnection } = await import("@/lib/github/client");
    await expect(verifyConnection("ghp_" + "x".repeat(40))).rejects.toThrow(
      /Failed to verify/
    );
  });

  // A log line names the kind of credential, never a piece of its value.
  describe("log metadata", () => {
    const TOKEN = "ghp_" + "a".repeat(36) + "Wxyz";
    const LAST4 = TOKEN.slice(-4);

    function everyLogMetadata(): string {
      return JSON.stringify(Object.values(logMock).map((fn) => fn.mock.calls));
    }

    it("logs a verified connection with the credential prefix only", async () => {
      requestMock.mockResolvedValueOnce({
        data: { login: "octocat" },
        headers: { "x-oauth-scopes": "repo" },
      });

      const { verifyConnection } = await import("@/lib/github/client");
      await verifyConnection(TOKEN);

      expect(logMock.info).toHaveBeenCalledWith(
        "[Github] Connection verified",
        expect.objectContaining({ credentialPrefix: "ghp_" })
      );
      expect(everyLogMetadata()).not.toContain(LAST4);
    });

    it.each([[401], [403]])(
      "logs a rejected token (%s) with the credential prefix only",
      async (status) => {
        requestMock.mockRejectedValueOnce({ status });

        const { verifyConnection } = await import("@/lib/github/client");
        await expect(verifyConnection(TOKEN)).rejects.toThrow(/invalid or expired/);

        expect(logMock.warn).toHaveBeenCalledWith(
          "[Github] Token rejected",
          expect.objectContaining({ credentialPrefix: "ghp_", status })
        );
        expect(everyLogMetadata()).not.toContain(LAST4);
      }
    );
  });
});

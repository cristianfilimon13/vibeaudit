import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Webhook side-effect idempotency.
 *
 * The disconnect side-effect (email) must fire only AFTER the durable state
 * change (Project.disconnectedAt) commits, and a GitHub redelivery of a
 * delivery that failed after the email must NOT re-send it. The
 * `disconnectedAt: null` filter is what makes the second delivery a no-op.
 */

const mockProjectUpdateManyAndReturn = vi.hoisted(() => vi.fn());
const mockInstallationFindUnique = vi.hoisted(() => vi.fn());
const mockInstallationUpdate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      updateManyAndReturn: (...a: unknown[]) => mockProjectUpdateManyAndReturn(...a),
    },
    githubInstallation: {
      findUnique: (...a: unknown[]) => mockInstallationFindUnique(...a),
      update: (...a: unknown[]) => mockInstallationUpdate(...a),
    },
    account: { findFirst: vi.fn() },
  },
}));

const mockSendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-source-disconnected-email", () => ({
  sendSourceDisconnectedEmail: (...a: unknown[]) => mockSendEmail(...a),
}));

const mockInvalidateToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/app-client", () => ({
  getInstallationOctokit: vi.fn(),
  invalidateInstallationToken: (...a: unknown[]) => mockInvalidateToken(...a),
}));

vi.mock("@/lib/github/repo-cache", () => ({
  syncInstallationRepositories: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

import { handleInstallation } from "@/lib/github/webhook-handlers";

const DELETED_PAYLOAD = {
  action: "deleted",
  installation: {
    id: 555,
    account: { id: 999, login: "acme", type: "Organization" },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockInstallationFindUnique.mockResolvedValue({
    id: "inst-db-1",
    userId: "user-1",
    accountLogin: "acme",
  });
  mockProjectUpdateManyAndReturn.mockResolvedValue([]);
  mockInstallationUpdate.mockResolvedValue({});
  mockInvalidateToken.mockResolvedValue(undefined);
});

describe("webhook disconnect idempotency", () => {
  it("commits Project.disconnectedAt BEFORE sending the email", async () => {
    const order: string[] = [];
    mockProjectUpdateManyAndReturn.mockImplementation(async () => {
      order.push("updateMany");
      return [{ id: "p1", name: "Proj" }];
    });
    mockSendEmail.mockImplementation(async () => {
      order.push("email");
    });

    await handleInstallation(DELETED_PAYLOAD);

    expect(order).toEqual(["updateMany", "email"]);
  });

  it("does not re-send the email on a redelivery (projects already disconnected)", async () => {
    // First delivery sees the still-connected project; redelivery sees none
    // because the first delivery already set disconnectedAt (the filter guard).
    mockProjectUpdateManyAndReturn
      .mockResolvedValueOnce([{ id: "p1", name: "Proj" }])
      .mockResolvedValueOnce([]);
    mockSendEmail.mockResolvedValue(undefined);

    // First delivery: succeeds through the email but then the installation
    // update throws — handler propagates, GitHub will redeliver.
    mockInstallationUpdate.mockRejectedValueOnce(new Error("db blip"));
    await expect(handleInstallation(DELETED_PAYLOAD)).rejects.toThrow("db blip");

    // Redelivery: re-runs the whole handler.
    mockInstallationUpdate.mockResolvedValueOnce({});
    await handleInstallation(DELETED_PAYLOAD);

    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it("sends no email when there are no connected projects", async () => {
    // The guarded write runs and matches no row: nothing to mail.
    mockProjectUpdateManyAndReturn.mockResolvedValue([]);
    await handleInstallation(DELETED_PAYLOAD);
    expect(mockProjectUpdateManyAndReturn).toHaveBeenCalledOnce();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});

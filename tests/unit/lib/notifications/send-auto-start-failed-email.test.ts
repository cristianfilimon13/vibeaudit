import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
    project: {
      findUnique: (...args: unknown[]) => mockProjectFindUnique(...args),
    },
  },
}));

const mockSendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/email", () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}));

import { sendAutoStartFailedEmail } from "@/lib/notifications/send-auto-start-failed-email";

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_APP_URL = "https://app.vibeaudit.test";
  mockUserFindUnique.mockResolvedValue({
    email: "user@example.com",
    notificationPrefs: null,
  });
  mockProjectFindUnique.mockResolvedValue({ slug: "project-1" });
  mockSendEmail.mockResolvedValue({ skipped: false });
});

describe("sendAutoStartFailedEmail", () => {
  it("reports a failed launch after a successful or skipped index", async () => {
    await sendAutoStartFailedEmail({
      userId: "user-1",
      projectId: "project-1",
      projectName: "Podcast CRM",
      reason: "launch_failed",
      errorMessage: "Audit launch failed. The details are in the server log (run run-1).",
    });
    const sent = mockSendEmail.mock.calls[0][0];
    for (const body of [sent.html, sent.text]) {
      expect(body).toContain("The next audit step could not start");
      expect(body).toContain("(run run-1)");
      expect(body).not.toContain("indexing failed");
    }
  });

  it("skips sending when user opted out of failed-run emails", async () => {
    mockUserFindUnique.mockResolvedValueOnce({
      email: "user@example.com",
      notificationPrefs: { emailOnRunFailed: false },
    });

    await expect(
      sendAutoStartFailedEmail({
        userId: "user-1",
        projectId: "project-1",
        projectName: "Podcast CRM",
        reason: "graph_failed",
        errorMessage: "graph builder crashed",
      })
    ).resolves.toEqual({
      skipped: true,
      reason: "prefs-disabled",
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("sends an email with project and retry urls", async () => {
    await sendAutoStartFailedEmail({
      userId: "user-1",
      projectId: "project-1",
      projectName: "Podcast CRM",
      reason: "clone_failed",
      errorMessage: "repository not found",
    });

    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "user@example.com",
        subject: "Podcast CRM — audit couldn't start",
        text: expect.stringContaining("https://app.vibeaudit.test/projects/project-1"),
        html: expect.stringContaining("Retry"),
      })
    );
  });

  it("builds the project URL from the slug, not the project id", async () => {
    mockProjectFindUnique.mockResolvedValueOnce({ slug: "podcast-crm" });

    await sendAutoStartFailedEmail({
      userId: "user-1",
      projectId: "cmtprojectcuid000",
      projectName: "Podcast CRM",
      reason: "clone_failed",
      errorMessage: "repository not found",
    });

    const sent = mockSendEmail.mock.calls[0][0];
    expect(sent.text).toContain(
      "https://app.vibeaudit.test/projects/podcast-crm"
    );
    expect(sent.text).not.toContain("cmtprojectcuid000");
  });
});

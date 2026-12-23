import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderGithubSourceDisconnectedEmail } from "@/lib/notifications/templates/github-source-disconnected";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockUserFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
  },
}));

const mockSendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/email", () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}));

describe("renderGithubSourceDisconnectedEmail", () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = "https://app.vibeaudit.test";
  });

  it("renders singular and plural project copy", () => {
    const single = renderGithubSourceDisconnectedEmail({
      accountLogin: "acme",
      projectNames: ["Podcast CRM"],
      settingsUrl: "https://app.vibeaudit.test/settings#integrations",
    });
    const plural = renderGithubSourceDisconnectedEmail({
      accountLogin: "acme",
      projectNames: ["Podcast CRM", "Internal Tools"],
      settingsUrl: "https://app.vibeaudit.test/settings#integrations",
    });

    expect(single.subject).toBe("Podcast CRM — GitHub App disconnected");
    expect(single.text).toContain("1 project");
    expect(plural.subject).toBe("2 projects — GitHub App disconnected");
    expect(plural.text).toContain("2 projects");
  });

  it("snapshots the rendered HTML body", () => {
    const email = renderGithubSourceDisconnectedEmail({
      accountLogin: "acme",
      projectNames: ["Podcast <CRM>", "Internal Tools"],
      settingsUrl: "https://app.vibeaudit.test/settings#integrations",
    });
    const body = email.html.match(/<h1[\s\S]*?<\/ul>/)?.[0].replace(/\s+/g, " ").trim();

    expect(body).toMatchInlineSnapshot(
      `"<h1 style="margin:0 0 10px;font-size:22px;line-height:1.2;letter-spacing:-0.02em">GitHub access was removed @acme</h1> <p style="margin:0 0 14px;color:#5A5550;font-size:14px;line-height:1.6">VibeAudit can no longer read 2 projects. Existing audit history stays available, but new audits need a connected source.</p> <ul style="margin:0 0 18px;padding:0 0 0 18px"><li style="margin:0 0 6px;color:#3A3733">Podcast &lt;CRM&gt;</li><li style="margin:0 0 6px;color:#3A3733">Internal Tools</li></ul>"`
    );
  });
});

describe("sendSourceDisconnectedEmail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = "https://app.vibeaudit.test";
    mockUserFindUnique.mockResolvedValue({
      email: "user@example.com",
      notificationPrefs: null,
    });
    mockSendEmail.mockResolvedValue({ skipped: false });
  });

  it("skips when the source-disconnected preference is off", async () => {
    mockUserFindUnique.mockResolvedValueOnce({
      email: "user@example.com",
      notificationPrefs: { emailOnSourceDisconnected: false },
    });
    const { sendSourceDisconnectedEmail } = await import(
      "@/lib/notifications/send-source-disconnected-email"
    );

    await expect(
      sendSourceDisconnectedEmail({
        userId: "user-1",
        accountLogin: "acme",
        projects: [{ id: "project-1", name: "Podcast CRM" }],
      })
    ).resolves.toEqual({ skipped: true, reason: "prefs-disabled" });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("sends one email listing all affected projects", async () => {
    const { sendSourceDisconnectedEmail } = await import(
      "@/lib/notifications/send-source-disconnected-email"
    );

    await sendSourceDisconnectedEmail({
      userId: "user-1",
      accountLogin: "acme",
      projects: [
        { id: "project-1", name: "Podcast CRM" },
        { id: "project-2", name: "Internal Tools" },
      ],
    });

    expect(mockSendEmail).toHaveBeenCalledOnce();
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "user@example.com",
        subject: "2 projects — GitHub App disconnected",
        text: expect.stringContaining("- Internal Tools"),
        html: expect.stringContaining("Podcast CRM"),
      })
    );
  });

  it("links to the Integrations tab of the settings page", async () => {
    const { sendSourceDisconnectedEmail } = await import(
      "@/lib/notifications/send-source-disconnected-email"
    );

    await sendSourceDisconnectedEmail({
      userId: "user-1",
      accountLogin: "acme",
      projects: [{ id: "project-1", name: "Podcast CRM" }],
    });

    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          "Open GitHub settings: https://app.vibeaudit.test/settings#integrations"
        ),
        html: expect.stringContaining('href="https://app.vibeaudit.test/settings#integrations"'),
      })
    );
  });
});

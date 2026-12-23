import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderAutoStartFailedEmail } from "@/lib/notifications/templates/auto-start-failed";
import { renderGithubSourceDisconnectedEmail } from "@/lib/notifications/templates/github-source-disconnected";
import { renderRunCompleteEmail } from "@/lib/notifications/templates/run-complete";
import { renderRunFailedEmail } from "@/lib/notifications/templates/run-failed";
import { emailShell, emailSubject } from "@/lib/notifications/templates/shared";

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.vibeaudit.test");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("emailSubject", () => {
  it("replaces header line breaks and control characters with a single space", () => {
    expect(emailSubject("a\r\nBcc: x@y\u0007")).toBe("a Bcc: x@y ");
  });

  it.each([...Array.from({ length: 32 }, (_, code) => code), 127])(
    "replaces character code %i without joining the surrounding words",
    (code) => {
      expect(emailSubject(`before${String.fromCharCode(code)}after`)).toBe(
        "before after"
      );
    }
  );

  it("collapses repeated spaces and preserves ordinary subject text", () => {
    expect(emailSubject("Café  日本語 — audit run #7 done · grade A++")).toBe(
      "Café 日本語 — audit run #7 done · grade A++"
    );
    expect(emailSubject("")).toBe("");
  });
});

function renderPartialRunComplete(projectName: string) {
  return renderRunCompleteEmail({
    projectName,
    runNumber: 7,
    grade: null,
    score: null,
    coverageMessage: "Partial audit · 15 of 16 domains audited. DevOps failed.",
    dashboardUrl: "https://app.vibeaudit.test/projects/project-1/runs/run-1",
  });
}

describe("template subjects", () => {
  const templates = [
    {
      name: "run complete",
      render: (projectName: string) => renderRunCompleteEmail({
        projectName,
        runNumber: 7,
        grade: "B",
        score: 85,
        coverageMessage: null,
        dashboardUrl: "https://app.vibeaudit.test/projects/project-1/runs/run-1",
      }),
    },
    {
      name: "partial run complete",
      render: renderPartialRunComplete,
    },
    {
      name: "run failed",
      render: (projectName: string) => renderRunFailedEmail({
        projectName,
        runNumber: 7,
        dashboardUrl: "https://app.vibeaudit.test/projects/project-1/runs/run-1",
      }),
    },
    {
      name: "auto-start failed",
      render: (projectName: string) => renderAutoStartFailedEmail({
        projectName,
        projectUrl: "https://app.vibeaudit.test/projects/project-1",
        retryUrl: "https://app.vibeaudit.test/projects/project-1",
        reason: "clone_failed",
      }),
    },
    {
      name: "GitHub source disconnected",
      render: (projectName: string) => renderGithubSourceDisconnectedEmail({
        projectNames: [projectName],
        settingsUrl: "https://app.vibeaudit.test/settings#integrations",
      }),
    },
  ];

  it.each(templates)("sanitizes the $name subject", ({ render }) => {
    const email = render("Project\r\nBcc: x@y\u0007\u007f");

    expect(email.subject).toMatch(/^Project Bcc: x@y — /);
    expect(Array.from(email.subject).every((character) => {
      const code = character.charCodeAt(0);
      return code > 31 && code !== 127;
    })).toBe(true);
  });
});

describe("run complete subject", () => {
  it("ends with the grade for a complete run", () => {
    const { subject } = renderRunCompleteEmail({
      projectName: "Podcast CRM",
      runNumber: 7,
      grade: "B",
      score: 85,
      coverageMessage: null,
      dashboardUrl: "https://app.vibeaudit.test/projects/project-1/runs/run-1",
    });

    expect(subject).toBe("Podcast CRM — audit run #7 done · grade B");
  });

  // 200 characters is the longest project name the API accepts.
  it.each(["Podcast CRM", "P".repeat(200)])(
    "ends with the partial audit for a partial run",
    (projectName) => {
      expect(renderPartialRunComplete(projectName).subject).toBe(
        `${projectName} — audit run #7 done · partial audit`
      );
    }
  );
});

describe("emailShell", () => {
  it("escapes the configured settings URL inside the href attribute", () => {
    const appUrl = 'https://app.vibeaudit.test/"<injected>&\'';
    vi.stubEnv("NEXT_PUBLIC_APP_URL", appUrl);

    const html = emailShell("<p>Audit done.</p>");
    const container = document.createElement("div");
    container.innerHTML = html;

    expect(html).toContain(
      'href="https://app.vibeaudit.test/&quot;&lt;injected&gt;&amp;&#39;/settings#notifications"'
    );
    expect(container.querySelector("a")?.getAttribute("href")).toBe(
      `${appUrl}/settings#notifications`
    );
    expect(container.querySelector("injected")).toBeNull();
  });
});

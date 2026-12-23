import { beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunCount = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...args: unknown[]) => mockAuditRunFindUnique(...args),
      count: (...args: unknown[]) => mockAuditRunCount(...args),
    },
  },
}));

const mockSendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/email", () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}));

const mockClaimEmailThrottle = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/throttle", () => ({
  claimEmailThrottle: (...args: unknown[]) => mockClaimEmailThrottle(...args),
}));

import {
  sendRunCompleteEmail,
  sendRunFailedEmail,
} from "@/lib/notifications/send-run-email";
import { renderRunCompleteEmail } from "@/lib/notifications/templates/run-complete";
import { publicFailureText } from "@/lib/audit/failure-text";
import { COVERAGE_RESULT_SELECT } from "@/lib/audit/run-coverage";
import { AuditDomain } from "@/generated/prisma";

const FINISHED_AT = new Date("2026-05-01T01:00:00.000Z");

/** A result row of a domain whose audit finished. */
function domainResult(
  domain: AuditDomain,
  overrides: {
    id?: string;
    createdAt?: Date;
    grade?: string | null;
    gradeRefined?: string | null;
    score?: number | null;
    scoreRefined?: number | null;
    findingsCompleteAt?: Date | null;
  } = {}
) {
  return {
    id: `result-${domain}`,
    createdAt: FINISHED_AT,
    grade: "B",
    gradeRefined: null,
    score: 80,
    scoreRefined: null,
    findingsCompleteAt: FINISHED_AT,
    auditPrompt: { domain },
    ...overrides,
  };
}

/** The columns of a domain whose audit did not finish. */
const FAILED_DOMAIN = {
  grade: null,
  gradeRefined: null,
  score: null,
  scoreRefined: null,
  findingsCompleteAt: null,
};

const run = {
  id: "run-1",
  slug: "run-1",
  projectId: "project-1",
  status: "COMPLETED",
  overallGrade: "B",
  errorMessage: "Worker timed out",
  createdAt: new Date("2026-05-01T00:00:00.000Z"),
  overallGradeRefined: null,
  phasePlan: [["SECURITY"], ["TESTING"]],
  results: [domainResult("SECURITY"), domainResult("TESTING", { score: 90 })],
  refinementRun: null,
  project: {
    id: "project-1",
    slug: "project-1",
    name: "Podcast CRM",
    user: {
      id: "user-1",
      email: "user@example.com",
      notificationPrefs: null,
    },
  },
};

// The failed email reads the run status again before it sends.
const failedRun = { ...run, status: "FAILED" };

/** 16 planned domains. The audit of DevOps did not finish. */
const partialRun = {
  ...run,
  status: "COMPLETED",
  phasePlan: [Object.values(AuditDomain)],
  results: Object.values(AuditDomain).map((domain) =>
    domainResult(domain, domain === "DEVOPS" ? FAILED_DOMAIN : {})
  ),
};

const DEVOPS_FAILED = "Partial audit · 15 of 16 domains audited. DevOps failed.";

interface SentEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

function sentEmail(): SentEmail {
  expect(mockSendEmail).toHaveBeenCalledOnce();
  return mockSendEmail.mock.calls[0][0] as SentEmail;
}

/** What the reader sees: no tags, no inline styles, no link targets. */
function visibleText(html: string): string {
  const body = new JSDOM(html).window.document.body;
  return (body.textContent ?? "").replace(/\s+/g, " ").trim();
}

function expectNoGradeOrScore(email: SentEmail) {
  for (const part of [email.subject, visibleText(email.html), email.text]) {
    expect(part).not.toMatch(/grade/i);
    expect(part).not.toContain("/100");
    expect(part).not.toMatch(/\b40\b/);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_APP_URL = "https://app.vibeaudit.test";
  mockAuditRunFindUnique.mockResolvedValue(run);
  mockAuditRunCount.mockResolvedValue(7);
  mockClaimEmailThrottle.mockResolvedValue(true);
  mockSendEmail.mockResolvedValue({ skipped: false });
});

describe("run email notifications", () => {
  it("skips complete email when prefs disable it", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      ...run,
      project: {
        ...run.project,
        user: {
          ...run.project.user,
          notificationPrefs: { emailOnRunComplete: false },
        },
      },
    });

    await expect(sendRunCompleteEmail("run-1")).resolves.toEqual({
      skipped: true,
      reason: "prefs-disabled",
    });
    expect(mockClaimEmailThrottle).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("skips failed email when throttled", async () => {
    mockAuditRunFindUnique.mockResolvedValue(failedRun);
    mockClaimEmailThrottle.mockResolvedValue(false);

    await expect(sendRunFailedEmail("run-1")).resolves.toEqual({
      skipped: true,
      reason: "throttled",
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("sends the failed email for a FAILED run", async () => {
    mockAuditRunFindUnique.mockResolvedValue(failedRun);

    await sendRunFailedEmail("run-1");

    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "user@example.com" })
    );
  });

  it("a run that failed on an error with the clone path: the email has no path and no key", async () => {
    const error = new Error(
      "ENOENT: open /srv/repos/project-1/app.ts (key sk-test1234567890abcdefghij)"
    );
    const errorMessage = publicFailureText(error, {
      phase: "audit",
      runId: "run-1",
      projectId: "project-1",
    });
    mockAuditRunFindUnique.mockResolvedValue({ ...failedRun, errorMessage });

    await sendRunFailedEmail("run-1");

    const email = mockSendEmail.mock.calls[0][0] as { html: string; text: string };
    for (const body of [email.html, email.text]) {
      expect(body).toContain("Audit failed. The details are in the server log (run run-1).");
      expect(body).not.toContain("/srv/repos");
      expect(body).not.toContain("sk-test");
    }
  });

  // A canceled run is terminal and was stopped by the user: no failure email,
  // and no throttle slot spent on it.
  it("sends no failed email for a CANCELED run", async () => {
    mockAuditRunFindUnique.mockResolvedValue({ ...run, status: "CANCELED" });

    await expect(sendRunFailedEmail("run-1")).resolves.toEqual({
      skipped: true,
      reason: "not-failed",
    });
    expect(mockAuditRunFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ status: true }),
      })
    );
    expect(mockClaimEmailThrottle).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("sends complete email with dashboard link and averaged score", async () => {
    await sendRunCompleteEmail("run-1");

    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "user@example.com",
        subject: "Podcast CRM — audit run #7 done · grade B",
        text: expect.stringContaining("score 85/100"),
        html: expect.stringContaining(
          "https://app.vibeaudit.test/projects/project-1/runs/run-1"
        ),
      })
    );
  });

  it("renders valid complete email HTML", () => {
    const email = renderRunCompleteEmail({
      projectName: "Podcast <CRM>",
      runNumber: 7,
      grade: "A",
      score: 95,
      coverageMessage: null,
      dashboardUrl: "https://app.vibeaudit.test/projects/project-1/runs/run-1",
    });
    const dom = new JSDOM(email.html);
    expect(dom.window.document.querySelector("a")?.getAttribute("href")).toBe(
      "https://app.vibeaudit.test/projects/project-1/runs/run-1"
    );
    expect(dom.window.document.body.textContent).toContain("Podcast <CRM>");
  });
});

describe("run complete email of a partial run", () => {
  // Older runs stored a grade under the old rule. A run finished now has none.
  it.each([
    ["with a stored grade", { overallGrade: "B", overallGradeRefined: "C" }],
    ["with no stored grade", { overallGrade: null, overallGradeRefined: null }],
  ])("says the coverage and has no grade or score: a run %s", async (_label, stored) => {
    mockAuditRunFindUnique.mockResolvedValue({ ...partialRun, ...stored });

    await sendRunCompleteEmail("run-1");

    const email = sentEmail();
    expect(email.subject).toBe("Podcast CRM — audit run #7 done · partial audit");
    // The whole visible text, so a grade pill cannot hide in it.
    expect(visibleText(email.html)).toBe(
      `VibeAudit check-up Podcast CRM audit run is done Run #7 finished. ${DEVOPS_FAILED} Open audit run Notification settings live in Account settings.`
    );
    expect(email.text).toBe(
      `Podcast CRM audit run #7 is done. ${DEVOPS_FAILED} Open it: https://app.vibeaudit.test/projects/project-1/runs/run-1`
    );
    expect(email.html).toContain(DEVOPS_FAILED);
    expectNoGradeOrScore(email);
  });

  it("has no score when no domain has one", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      ...partialRun,
      overallGrade: null,
      results: partialRun.results.map((result) => ({ ...result, score: null })),
    });

    await sendRunCompleteEmail("run-1");

    expectNoGradeOrScore(sentEmail());
  });

  it("names a planned domain that left no result", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      ...partialRun,
      results: partialRun.results.filter(({ auditPrompt }) => auditPrompt.domain !== "DEVOPS"),
    });

    await sendRunCompleteEmail("run-1");

    const email = sentEmail();
    const message = "Partial audit · 15 of 16 domains audited. DevOps has no result.";
    expect(visibleText(email.html)).toContain(message);
    expect(email.text).toContain(message);
    expectNoGradeOrScore(email);
  });

  it("follows the newest result of a domain", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      ...run,
      results: [
        ...run.results,
        domainResult("TESTING", {
          ...FAILED_DOMAIN,
          id: "result-TESTING-newer",
          createdAt: new Date("2026-05-01T02:00:00.000Z"),
        }),
      ],
    });

    await sendRunCompleteEmail("run-1");

    const email = sentEmail();
    expect(email.text).toContain("Partial audit · 1 of 2 domains audited. Testing failed.");
    expectNoGradeOrScore(email);
  });

  it.each([
    [
      "PARTIAL_FAILED",
      "Note: quality review was partial for this run — 4 of 9 findings reviewed by our automated quality gate.",
    ],
    [
      "FAILED",
      "Note: quality review could not run for this audit. Findings are shown as produced by the audit engine.",
    ],
  ])("keeps the quality review note: refinement %s", async (status, note) => {
    mockAuditRunFindUnique.mockResolvedValue({
      ...partialRun,
      refinementRun: {
        status,
        findingsInput: 9,
        reviewerCallsCount: 5,
        reviewerCallsFailed: 1,
      },
    });

    await sendRunCompleteEmail("run-1");

    const email = sentEmail();
    for (const part of [visibleText(email.html), email.text]) {
      expect(part).toContain(DEVOPS_FAILED);
      expect(part).toContain(note);
    }
    expectNoGradeOrScore(email);
  });

  it("reads the plan and the coverage columns of the live results", async () => {
    mockAuditRunFindUnique.mockResolvedValue(partialRun);

    await sendRunCompleteEmail("run-1");

    expect(mockAuditRunFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          phasePlan: true,
          results: {
            where: { deletedAt: null },
            select: { ...COVERAGE_RESULT_SELECT, score: true, scoreRefined: true },
          },
        }),
      })
    );
  });
});

describe("run complete email of a complete run", () => {
  const visible = (pill: string, grade: string, score: number) =>
    `VibeAudit check-up ${pill} Podcast CRM audit run is done Run #7 finished with grade ${grade} and score ${score}/100. Open audit run Notification settings live in Account settings.`;
  const text = (grade: string, score: number) =>
    `Podcast CRM audit run #7 is done. Grade ${grade}, score ${score}/100. Open it: https://app.vibeaudit.test/projects/project-1/runs/run-1`;

  const refined = {
    ...run,
    status: "COMPLETED",
    overallGrade: "B",
    overallGradeRefined: "C",
    results: [
      domainResult("SECURITY", { score: 80, scoreRefined: 70 }),
      domainResult("TESTING", { score: 90, scoreRefined: 74 }),
    ],
  };

  // Controls: these emails read the same before and after the coverage rule.
  it.each([
    ["the mean of the domain scores", run, "B", "B", 85],
    ["the refined grade and scores", refined, "C", "C", 72],
    [
      "the refined grade and scores after a completed quality review",
      {
        ...refined,
        refinementRun: { status: "COMPLETED", findingsInput: 1, reviewerCallsCount: 1, reviewerCallsFailed: 0 },
      },
      "C",
      "C",
      72,
    ],
    [
      "the score of the grade when no domain has a score",
      {
        ...run,
        overallGrade: null,
        overallGradeRefined: "A++",
        results: run.results.map((result) => ({ ...result, grade: null, gradeRefined: "A", score: null })),
      },
      "A",
      "A++",
      95,
    ],
    // 40 is the score of a real E, so the "no 40" checks above can fail.
    [
      "40 for a real E",
      {
        ...run,
        overallGrade: "E",
        results: run.results.map((result) => ({ ...result, grade: "E", score: null })),
      },
      "E",
      "E",
      40,
    ],
    [
      "a run without a plan, from its results",
      { ...run, phasePlan: null },
      "B",
      "B",
      85,
    ],
  ])("control: sends %s", async (_label, completeRun, pill, grade, score) => {
    mockAuditRunFindUnique.mockResolvedValue(completeRun);

    await sendRunCompleteEmail("run-1");

    const email = sentEmail();
    expect(email.subject).toBe(`Podcast CRM — audit run #7 done · grade ${grade}`);
    expect(visibleText(email.html)).toBe(visible(pill, grade, score));
    expect(email.text).toBe(text(grade, score));
  });

  it("control: a failed quality review sends the raw grade and the raw scores", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      ...refined,
      refinementRun: { status: "FAILED", findingsInput: 0, reviewerCallsCount: 0, reviewerCallsFailed: 0 },
    });

    await sendRunCompleteEmail("run-1");

    const email = sentEmail();
    const note =
      "Note: quality review could not run for this audit. Findings are shown as produced by the audit engine.";
    expect(email.subject).toBe("Podcast CRM — audit run #7 done · grade B");
    expect(visibleText(email.html)).toBe(
      `VibeAudit check-up B Podcast CRM audit run is done Run #7 finished with grade B and score 85/100. Open audit run ${note} Learn more about quality review Notification settings live in Account settings.`
    );
    expect(email.text).toBe(
      `Podcast CRM audit run #7 is done. Grade B, score 85/100. ${note} Learn more about quality review: https://app.vibeaudit.test/help/quality-review. Open it: https://app.vibeaudit.test/projects/project-1/runs/run-1`
    );
  });

  it("counts a domain once, by its newest result", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      ...run,
      results: [
        domainResult("TESTING", {
          id: "result-TESTING-older",
          createdAt: new Date("2026-05-01T00:30:00.000Z"),
          score: 10,
        }),
        ...run.results,
      ],
    });

    await sendRunCompleteEmail("run-1");

    expect(sentEmail().text).toBe(text("B", 85));
  });

  // The raw columns are empty on a run graded from its findings, so a failed
  // quality review leaves the email without a grade.
  it("has no score when the run has no grade and no domain score", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      ...run,
      overallGrade: null,
      overallGradeRefined: "C",
      results: run.results.map((result) => ({ ...result, grade: null, gradeRefined: "C", score: null })),
      refinementRun: { status: "FAILED", findingsInput: 0, reviewerCallsCount: 0, reviewerCallsFailed: 0 },
    });

    await sendRunCompleteEmail("run-1");

    const email = sentEmail();
    expect(email.subject).toBe("Podcast CRM — audit run #7 done · grade N/A");
    // The whole start of the body: a badge would put a letter before the project name.
    expect(visibleText(email.html)).toMatch(
      /^VibeAudit check-up Podcast CRM audit run is done Run #7 finished with grade N\/A\. Open audit run/
    );
    expect(email.text).toContain("audit run #7 is done. Grade N/A. Note:");
    for (const part of [visibleText(email.html), email.text]) {
      expect(part).not.toContain("/100");
      expect(part).not.toContain("null");
      expect(part).not.toMatch(/\b40\b/);
    }
  });
});

describe("run failed email", () => {
  // The two emails share one read of the run. Coverage changes only the other one.
  it.each([
    ["a complete run", failedRun],
    ["a partial run", { ...partialRun, status: "FAILED" }],
    [
      "a run that stopped before its plan",
      { ...failedRun, overallGrade: null, phasePlan: null, results: [] },
    ],
  ])("control: reads the same for %s", async (_label, stoppedRun) => {
    mockAuditRunFindUnique.mockResolvedValue(stoppedRun);

    await sendRunFailedEmail("run-1");

    const email = sentEmail();
    expect(email.subject).toBe("Podcast CRM — audit run #7 failed");
    expect(visibleText(email.html)).toBe(
      "VibeAudit check-up Podcast CRM audit run failed Run #7 did not finish. The project is safe; this just needs another check-up. Worker timed out Open audit run Notification settings live in Account settings."
    );
    expect(email.text).toBe(
      "Podcast CRM audit run #7 failed. Worker timed out Open it: https://app.vibeaudit.test/projects/project-1/runs/run-1"
    );
  });
});

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Locator } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";
import {
  coverageMessage,
  notAuditedReason,
  type DomainOutcome,
  type RunCoverage,
} from "../../src/lib/audit/coverage-message";
import { severityOrder, type SeverityCount } from "../../src/lib/findings/grade";
import type { LiveGrade } from "../../src/lib/findings/live-grade";
import { expect, test, type Page } from "./fixtures/project-route";

// A partial run in the browser. The expected text comes from the API answer and
// from the archive that the dialog downloads, so a screen that says something else
// about a domain fails here. The proxy allows 100 API requests per minute from one
// address, so each page opens once and carries all its checks.

// On a narrower page the domain table hides its column per severity.
test.use({ viewport: { width: 1600, height: 1000 } });

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "storageState", "Reports need a signed-in owner.");
});

const WITH_FINDINGS = "SECURITY";
const CLEAN = "ACCESSIBILITY";
const FAILED = "PERFORMANCE";
const MISSING = "DEVOPS";
const DOMAINS = [WITH_FINDINGS, CLEAN, FAILED, MISSING] as const;
type Domain = (typeof DOMAINS)[number];

type ProjectRoute = Parameters<Parameters<typeof test>[2]>[0]["projectRoute"];

/**
 * Turns the empty run of the fixture into the run that the worker leaves when one
 * answer was interrupted and one result was not stored. Every row belongs to the
 * run, so it goes away with the project of the fixture.
 */
async function seedPartialRun({ db, run }: ProjectRoute): Promise<void> {
  const finishedAt = new Date("2026-05-09T10:00:00.000Z");
  const finding = (
    title: string,
    severity: "HIGH" | "MEDIUM",
    reviewedSeverity: "HIGH" | "MEDIUM" = severity,
  ) => ({
    title,
    severity,
    reviewedSeverity,
    category: "Synthetic",
    description: "A synthetic finding.",
    filePath: "src/api.ts",
    lineNumber: 1,
    fingerprint: randomUUID(),
  });
  // The runner stores no raw grade for a new audit.
  const audited = (gradeRefined: "A" | "D") => ({
    grade: null,
    gradeRefined,
    findingsCompleteAt: finishedAt,
    markdownRaw: "# Synthetic report",
    markdownRefined: "# Synthetic report",
  });
  const failure = `# ${FAILED} Audit Failed\n\nError: The CLI produced more output than the limit (32 MiB).`;
  const outcomes = [
    {
      domain: WITH_FINDINGS,
      data: {
        ...audited("D"),
        findings: {
          create: [
            finding("Missing input check", "HIGH"),
            finding("Verbose error text", "HIGH", "MEDIUM"),
            finding("Unused constant", "MEDIUM"),
          ],
        },
      },
    },
    { domain: CLEAN, data: audited("A") },
    { domain: FAILED, data: { markdownRaw: failure, markdownRefined: failure } },
  ] satisfies { domain: Domain; data: object }[];
  const results = await Promise.all(
    outcomes.map(async ({ domain, data }) => {
      const prompt = await db.auditPrompt.findFirstOrThrow({
        where: { domain, active: true },
        orderBy: { version: "desc" },
        select: { id: true, version: true },
      });
      return { ...data, auditPromptId: prompt.id, promptVersion: prompt.version, createdAt: finishedAt };
    }),
  );
  await db.auditRun.update({
    where: { id: run.id },
    data: {
      engine: "claude_api",
      phasePlan: [[...DOMAINS]],
      errorMessage: "2/4 domains completed successfully",
      results: { create: results },
      refinementRun: {
        create: {
          status: "COMPLETED",
          rulesVersion: "synthetic",
          reviewerModelVersion: "synthetic",
          reviewerPromptVersion: "synthetic",
        },
      },
    },
  });
}

/** Refuses every request that changes state: opening a report must not send one. */
async function interceptWrites(page: Page): Promise<string[]> {
  const writes: string[] = [];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (["GET", "HEAD", "OPTIONS"].includes(request.method()) || path.startsWith("/api/auth/")) {
      return route.continue();
    }
    writes.push(`${request.method()} ${path}`);
    return route.abort();
  });
  return writes;
}

async function getJson<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return (await response.json()) as T;
}

/** What the report of one domain says in its head. */
interface FileView {
  grade: string | null;
  score: string | null;
  reason: string | null;
  counts: SeverityCount;
  coverage: string;
}

function readHead(markdown: string): FileView {
  const line = (label: string) => new RegExp(`^${label}: (.+)$`, "m").exec(markdown)?.[1] ?? null;
  const graded = /^([A-F]) \((\d+\/100)\)$/.exec(line("Grade") ?? "");
  const reason = line("Status") === "Not audited" ? line("Reason") : null;
  const counted = line("Active severity counts");
  const count = (severity: string) => {
    // Only a domain that was not audited can have no counts: it then lists no finding.
    if (counted === null && reason !== null) return 0;
    const value = new RegExp(`${severity}: (\\d+)`).exec(counted ?? "")?.[1];
    if (value === undefined) throw new Error(`The report has no ${severity} count`);
    return Number(value);
  };
  return {
    grade: graded?.[1] ?? null,
    score: graded?.[2] ?? null,
    reason,
    counts: Object.fromEntries(severityOrder.map((severity) => [severity, count(severity)])) as SeverityCount,
    coverage: /^\d+ of \d+ domains audited/.exec(line("Run coverage") ?? "")?.[0] ?? "",
  };
}

/** Downloads the archive from the dialog, with only `severity` ticked when it is given. */
async function downloadArchive(page: Page, button: string, severity?: string): Promise<Record<string, string>> {
  await page.getByRole("button", { name: button, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Download findings" });
  await expect(dialog).toContainText("The archive also includes the domains that were not audited.");
  if (severity) {
    // The counts must be there first: when they load, they reset the ticks.
    const option = dialog.getByRole("checkbox", { name: new RegExp(`^${severity} \\(\\d+ finding`) });
    await expect(option).toBeEnabled();
    await dialog.getByRole("checkbox", { name: "All" }).uncheck();
    await option.check();
  }
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download", exact: true }).click();
  const files = unzipSync(new Uint8Array(await readFile(await (await download).path())));
  await expect(dialog).toBeHidden();
  return Object.fromEntries(Object.entries(files).map(([name, content]) => [name, strFromU8(content)]));
}

/**
 * The files of the archive by domain. Each one must be byte for byte the file that
 * the API gives for its domain, and the archive must hold no other file.
 */
async function filesByDomain(
  page: Page,
  runId: string,
  archive: Record<string, string>,
  filter = "",
): Promise<Partial<Record<Domain, string>>> {
  const files: Partial<Record<Domain, string>> = {};
  const single: Record<string, string> = {};
  for (const domain of DOMAINS) {
    const response = await page.request.get(`/api/runs/${runId}/export?domain=${domain}${filter}`);
    if (response.status() === 404) continue;
    expect(response.status(), domain).toBe(200);
    const name = /filename="([^"]+)"/.exec(response.headers()["content-disposition"] ?? "")?.[1];
    if (!name) throw new Error(`The file of ${domain} has no name`);
    single[name] = await response.text();
    files[domain] = archive[name];
  }
  expect(archive).toEqual(single);
  return files;
}

async function readHeads(page: Page, runId: string, button: string): Promise<Record<Domain, FileView>> {
  const files = await filesByDomain(page, runId, await downloadArchive(page, button));
  expect(Object.keys(files)).toEqual([...DOMAINS]);
  return Object.fromEntries(
    Object.entries(files).map(([domain, markdown]) => [domain, readHead(markdown)]),
  ) as Record<Domain, FileView>;
}

/** The row of a domain shows the grade and the counts of its file, or that it was not audited. */
async function expectRow(page: Page, domain: Domain, head: FileView, reason: string | null): Promise<void> {
  const row = page.locator(`tr[data-domain="${domain}"]`);
  const grades = row.getByRole("img", { name: /^Grade/ });
  if (reason !== null) {
    await expect(row).toContainText(`Not audited · ${reason}`);
    await expect(row).toContainText("No grade");
    await expect(row).toContainText("No counts");
    await expect(grades).toHaveCount(0);
    return;
  }
  await expect(grades).toHaveAccessibleName(`Grade ${head.grade}`);
  await expect(row).not.toContainText("Not audited");
  // One cell per severity, between the bar and the grade. A zero also has a dot.
  const cells = await row.getByRole("cell").allTextContents();
  const shown = cells.slice(2, 2 + severityOrder.length).map((text) => {
    const digits = text.replace(/\D/g, "");
    return digits === "" ? null : Number(digits);
  });
  expect(shown, domain).toEqual(severityOrder.map((severity) => head.counts[severity]));
}

/** The coverage stands in the place of the grade, with a link to each domain that is left. */
async function expectCoverage(page: Page, coverage: RunCoverage, head: FileView): Promise<void> {
  const message = coverageMessage(coverage);
  if (message === null) throw new Error("The run must be partial");
  expect(head.coverage).toBe(`${coverage.evaluated} of ${coverage.planned} domains audited`);
  const links = page.getByRole("list", { name: "Domains that were not audited" });
  await expect(links.locator("..")).toContainText(message);
  await expect(links.locator("..")).toContainText(head.coverage);
  await expect(links.getByRole("link")).toHaveCount(coverage.notEvaluated.length);
}

/** The text wraps inside the window: no line is cut and none leaves the screen. */
async function expectWrapped(text: Locator): Promise<void> {
  await expect(text).toBeVisible();
  const box = await text.evaluate((element) => {
    const { left, right } = element.getBoundingClientRect();
    return { left, right, hidden: element.scrollWidth - element.clientWidth, window: innerWidth };
  });
  expect(box.hidden).toBe(0);
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(box.window);
}

interface RunBody {
  coverage: RunCoverage;
  liveGrade: LiveGrade;
  results: { id: string; failureReason: string | null; auditPrompt: { domain: string } }[];
}

interface ProjectBody {
  coverage: RunCoverage;
  liveGrade: LiveGrade["overall"];
  latestScores: {
    domain: string;
    outcome: DomainOutcome | null;
    grade: string | null;
    score: number | null;
    severityCounts: SeverityCount;
  }[];
}

const NO_GRADE = { grade: null, score: null, cleanupEffort: null };

test("the run page and the domain pages say what the API and the archive say", async ({ page, projectRoute }) => {
  await seedPartialRun(projectRoute);
  const { project, run } = projectRoute;
  const writes = await interceptWrites(page);
  const report = `/projects/${project.slug}/runs/${run.slug}`;
  const { coverage, liveGrade, results } = await getJson<RunBody>(page, `/api/runs/${run.id}`);
  expect(liveGrade.overall).toMatchObject(NO_GRADE);

  await page.goto(report);
  const heads = await readHeads(page, run.id, "Download findings");
  await expectCoverage(page, coverage, heads[CLEAN]);
  await expect(page.locator("[data-run-status]")).toHaveText(coverageMessage(coverage) ?? "");

  const reasons = Object.fromEntries(
    DOMAINS.map((domain) => {
      const left = coverage.notEvaluated.find((entry) => entry.domain === domain);
      const result = results.find(({ auditPrompt }) => auditPrompt.domain === domain);
      return [domain, left ? notAuditedReason(left.outcome, result?.failureReason ?? null) : null];
    }),
  ) as Record<Domain, string | null>;
  for (const domain of DOMAINS) {
    const result = results.find(({ auditPrompt }) => auditPrompt.domain === domain);
    const live = result ? liveGrade.domains[result.id] : null;
    expect(heads[domain].reason, domain).toBe(reasons[domain]);
    expect(heads[domain].grade, domain).toBe(live?.grade ?? null);
    await expectRow(page, domain, heads[domain], reasons[domain]);
  }
  // The only grades on the page are those of the audited domains.
  const grades = page.getByRole("main").getByRole("img", { name: /^Grade/ });
  await expect(grades).toHaveCount(coverage.evaluated);

  for (const domain of DOMAINS) {
    await page.goto(`${report}/domains/${domain.toLowerCase()}`);
    const main = page.getByRole("main");
    const head = heads[domain];
    if (head.reason !== null) {
      await expect(main.getByText(`Not audited · ${head.reason}`)).toBeVisible();
      await expect(main.getByRole("button", { name: "Re-audit domain" })).toBeVisible();
      await expect(grades).toHaveCount(0);
      await expect(main).not.toContainText("/100");
    } else {
      const total = severityOrder.reduce((sum, severity) => sum + head.counts[severity], 0);
      await expect(grades).toHaveAccessibleName(`Grade ${head.grade}`);
      await expect(main).toContainText(`${total} findings·score ${head.score}`);
      await expect(main).not.toContainText("Not audited");
    }
  }
  expect(writes).toEqual([]);
});

test("the project page says what the API and the archive say, with and without a filter", async ({ page, projectRoute }) => {
  await seedPartialRun(projectRoute);
  const { project, run } = projectRoute;
  const writes = await interceptWrites(page);
  const { coverage, liveGrade, latestScores } = await getJson<ProjectBody>(page, `/api/projects/${project.id}`);
  expect(liveGrade).toMatchObject(NO_GRADE);

  await page.goto(`/projects/${project.slug}`);
  const heads = await readHeads(page, run.id, "Download all findings");
  await expectCoverage(page, coverage, heads[CLEAN]);

  for (const domain of DOMAINS) {
    const score = latestScores.find((entry) => entry.domain === domain);
    if (!score) throw new Error(`The project has no row for ${domain}`);
    const { outcome } = score;
    expect(heads[domain].reason === null, domain).toBe(outcome === "EVALUATED");
    expect([heads[domain].grade, heads[domain].counts], domain).toEqual([score.grade, score.severityCounts]);
    // The project does not load the failure text of a run. The page says that the
    // audit did not finish, and links to the run, which says why.
    const reason = outcome === "FAILED" || outcome === "MISSING" ? notAuditedReason(outcome, null) : null;
    await expectRow(page, domain, heads[domain], reason);
  }
  const grades = page.getByRole("main").getByRole("img", { name: /^Grade [A-F]$/ });
  await expect(grades).toHaveCount(coverage.evaluated);

  // With a filter, the clean domain has nothing to list. A domain that was not
  // audited stays: without its file, the archive would read as a clean result.
  const archive = await downloadArchive(page, "Download all findings", "Medium");
  const files = await filesByDomain(page, run.id, archive, "&severity=MEDIUM");
  expect(Object.keys(files)).toEqual([WITH_FINDINGS, FAILED, MISSING]);
  for (const [domain, markdown] of Object.entries(files)) {
    expect(readHead(markdown), domain).toEqual(heads[domain as Domain]);
  }
  // The filter reads the severity of the reviewer, like the grade.
  expect(files[WITH_FINDINGS]).toContain("Verbose error text");
  expect(files[WITH_FINDINGS]).not.toContain("Missing input check");
  expect(writes).toEqual([]);
});

test("on a phone, the coverage message and the reason of a failed domain wrap", async ({ page, projectRoute }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedPartialRun(projectRoute);
  const { db, project, run } = projectRoute;
  const report = `/projects/${project.slug}/runs/${run.slug}`;
  const { coverage } = await getJson<RunBody>(page, `/api/runs/${run.id}`);

  await page.goto(report);
  const links = page.getByRole("list", { name: "Domains that were not audited" });
  await expectWrapped(links.locator("..").getByText(coverageMessage(coverage) ?? "", { exact: true }));

  // The list of the domains with their progress shows only while the run is active.
  await db.auditRun.update({ where: { id: run.id }, data: { status: "REFINING", completedAt: null } });
  await page.goto(report);
  const row = page.getByRole("listitem", { name: "Performance: failed" });
  await expectWrapped(row.getByText("The CLI produced more output than the limit (32 MiB)."));
});

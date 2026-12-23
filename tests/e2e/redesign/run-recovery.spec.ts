import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "../fixtures/project-route";

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "storageState", "Reports need a signed-in owner.");
});

// Keep the real report reads and slug resolution. Never enqueue an audit.
async function interceptWrites(
  page: Page,
  launch?: { path: string; status: number; json: object }
) {
  const writes: { method: string; path: string; body: string | null }[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (["GET", "HEAD", "OPTIONS"].includes(method) || path.startsWith("/api/auth/")) {
      return route.continue();
    }
    writes.push({ method, path, body: request.postData() });
    if (launch && method === "POST" && path === launch.path) {
      return route.fulfill({ status: launch.status, json: launch.json });
    }
    return route.abort();
  });
  return writes;
}

for (const existing of [false, true]) {
  const action = existing ? "links to the active run" : "opens a new run on the same branch";
  test(`a failed report ${action} after the layout loaded`, async ({ page, projectRoute }) => {
    const { db, project, previous } = projectRoute;
    const branch = existing ? null : "feature/login";
    await db.auditRun.update({
      where: { id: previous.id },
      data: { status: "FAILED", branch, engine: "codex_cli", errorMessage: "The audit timed out." },
    });
    const base = `/projects/${project.slug}/runs`;
    const report = `${base}/${previous.slug}`;
    const path = `/api/projects/${project.id}/runs`;
    const target = { id: randomUUID(), slug: "2026-05-10" };
    const writes = await interceptWrites(page, {
      path,
      status: existing ? 200 : 201,
      json: existing ? { ...target, existing: true } : target,
    });
    await page.goto(report);
    const start = page.getByRole("button", { name: "Start a new run" });
    await expect(start).toBeVisible();

    // The slug is new to this layout. Keep the fixture terminal so no worker can pick it up.
    await db.auditRun.create({
      data: { ...target, projectId: project.id, runNumber: 3, status: "COMPLETED", completedAt: new Date() },
    });
    const destination = page.waitForResponse(`/api/runs/${target.id}`);
    await start.press("Enter");
    if (existing) {
      await expect(page.getByText("This project already has an active audit.")).toBeVisible();
      await expect(page).toHaveURL(report);
      await page.getByRole("link", { name: "View run" }).click();
    }
    await expect(page).toHaveURL(`${base}/${target.slug}`);
    expect((await destination).status()).toBe(200);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "POST", path });
    expect(JSON.parse(writes[0].body ?? "null")).toEqual(branch ? { branch } : {});
    const original = await db.auditRun.findUniqueOrThrow({ where: { id: previous.id } });
    expect(original.status).toBe("FAILED");
  });
}

test("a completed report links only failed domains, even after refinement", async ({
  page, projectRoute,
}) => {
  const { db, project, run } = projectRoute;
  const domains = ["SECURITY", "CODE_QUALITY", "DEVOPS"] as const;
  const prompts = await Promise.all(domains.map((domain) =>
    db.auditPrompt.findFirstOrThrow({
      where: { domain, active: true },
      orderBy: { version: "desc" },
      select: { id: true, domain: true, version: true },
    })
  ));
  // The text that the runner stores. The page shows only the known public reasons.
  const reason = `Domain audit failed. The details are in the server log (run ${run.id}).`;
  await db.auditRun.update({
    where: { id: run.id },
    data: {
      engine: "codex_cli",
      overallGrade: "B",
      results: {
        create: prompts.map(({ id, domain, version }) => {
          const failed = domain !== "DEVOPS";
          const text = failed
            ? `# ${domain} Audit Failed\n\nError: ${reason}`
            : "# Working report mentioning Audit Failed";
          return {
            auditPromptId: id, promptVersion: version,
            grade: failed ? null : "B", gradeRefined: failed ? "A" : "B",
            findingsCompleteAt: failed ? null : new Date(),
            markdownRaw: text, markdownRefined: text, tokensUsed: 12, durationMs: 100,
          };
        }),
      },
    },
  });

  const writes = await interceptWrites(page);
  const report = `/projects/${project.slug}/runs/${run.slug}`;
  await page.goto(report);
  // The text is also in the live region, which is not visible. The notice is the
  // one that holds the links.
  const links = page.getByRole("list", { name: "Domains that were not audited" });
  await expect(links.getByRole("link")).toHaveCount(2);
  await expect(links.locator("..")).toContainText(
    "Partial audit · 1 of 3 domains audited. Security and Code Quality failed."
  );
  await expect(page.getByText(/domains failed\./)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Retry .*failed|Start a new run/ })).toHaveCount(0);
  for (const [name, slug] of [["Security", "security"], ["Code Quality", "code_quality"]]) {
    await links.getByRole("link", { name }).click();
    await expect(page).toHaveURL(`${report}/domains/${slug}`);
    await expect(page.getByRole("button", { name: "Re-audit domain" })).toBeVisible();
    await expect(
      page.getByRole("main").getByText(`Not audited · ${reason}`)
    ).toBeVisible();
    await page.goto(report);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(links.getByRole("link", { name: "Security" })).toBeInViewport();
  expect(writes).toEqual([]);
});

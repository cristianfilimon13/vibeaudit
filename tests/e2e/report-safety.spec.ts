import { expect, test } from "./fixtures/project-route";

// Exercise the same real report with and without its owner's session. Client
// rendering, status changes and the download all read the same database rows.
test("report access, fixed findings and safe Markdown rendering", async ({
  page, request, baseURL, projectRoute,
}, testInfo) => {
  if (!baseURL) throw new Error("A local baseURL is required");
  const { db, project, run } = projectRoute;
  const prompt = await db.auditPrompt.findFirstOrThrow({
    where: { domain: "SECURITY", active: true },
    select: { id: true, version: true },
  });
  const image = "![Diagram preview](/api/health?report-preview)";
  const summary = `Review the configuration. ${image}`;
  const result = await db.auditResult.create({
    data: {
      auditRunId: run.id,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      grade: "B",
      score: 84,
      summary,
      markdownRaw: `## Summary\n\n${summary}`,
    },
  });
  const finding = {
    auditResultId: result.id,
    severity: "HIGH" as const,
    category: "Security",
    description: "Review the configuration.",
    lineNumber: 12,
  };
  const locked = await db.finding.create({
    data: { ...finding, status: "FIXED", fingerprint: "locked", title: "Verified fix" },
  });
  const unsafe = await db.finding.create({
    data: { ...finding, fingerprint: "outside", filePath: "../x", title: "Outside the repository" },
  });
  const safe = await db.finding.create({
    data: { ...finding, fingerprint: "inside", filePath: "src/app.ts", title: "Inside the repository" },
  });

  const patch = await request.patch(`/api/findings/${locked.id}`, {
    data: { status: "OPEN" },
    headers: { Origin: new URL(baseURL).origin },
    maxRedirects: 0,
  });
  const download = await request.get(`/api/runs/${run.id}/export?domain=SECURITY`, {
    maxRedirects: 0,
  });
  expect(await db.finding.findUniqueOrThrow({ where: { id: locked.id } }))
    .toMatchObject({ status: "FIXED" });
  if (testInfo.project.name === "no-auth") {
    for (const response of [patch, download]) {
      expect(response.status()).toBe(307);
      expect(new URL(response.headers().location, baseURL).pathname).toBe("/auth/login");
    }
    return;
  }

  expect(patch.status()).toBe(400);
  expect(await patch.json()).toMatchObject({ error: "Fixed findings are locked" });
  expect(download.status()).toBe(200);
  const markdown = await download.text();
  expect(markdown.split("\n").slice(0, 5).join("\n")).toContain("viewer that strips HTML");
  expect(markdown).toContain(image);

  const requests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("report-preview")) requests.push(req.url());
  });
  await page.goto(`/projects/${project.slug}/runs/${run.slug}/domains/security#finding-${unsafe.id}`);
  await expect(page.getByText("Diagram preview", { exact: true })).toBeVisible();
  await expect(page.getByRole("img", { name: "Diagram preview" })).toHaveCount(0);
  const row = page.locator(`#finding-${unsafe.id}`);
  await expect(row.getByRole("button", { name: /Outside the repository/ }))
    .toHaveAttribute("aria-expanded", "true");
  await expect(row.getByText("../x:12", { exact: true })).toBeVisible();
  await expect(row.getByRole("link", { name: "Open on GitHub" })).toHaveCount(0);
  const other = page.locator(`#finding-${safe.id}`);
  await other.getByRole("button", { name: /Inside the repository/ }).click();
  await expect(other.getByRole("link", { name: "Open on GitHub" }))
    .toHaveAttribute("href", "https://github.com/sample/review-notes/blob/main/src/app.ts#L12");
  expect(requests).toEqual([]);
});

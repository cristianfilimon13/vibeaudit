import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { test, expect } from "./fixtures/project-route";

const browse = "/api/projects/discover/filesystem";
const help = "/help/quality-review";

test("folder discovery respects the session and the configured root", async ({
  request, baseURL,
}, testInfo) => {
  const listing = await request.get(browse, { maxRedirects: 0 });
  if (testInfo.project.name === "no-auth") {
    expect(listing.status()).toBe(307);
    const login = new URL(listing.headers().location, baseURL);
    expect(login.pathname).toBe("/auth/login");
    expect(login.searchParams.get("callbackUrl")).toBe(browse);
    return;
  }

  // A self-hosted instance can turn off filesystem projects entirely.
  if (listing.status() === 403) {
    const body = await listing.json();
    expect(["filesystem_disabled", "no_root"]).toContain(body.code);
    expect(body).toEqual({ code: body.code, error: body.code });
    return;
  }
  expect(listing.status()).toBe(200);
  const { root, parent, path } = await listing.json();
  expect(parent).toBeNull();
  expect(path).toBe(root);
  const missing = ".missing-" + randomUUID();
  const inside = await request.get(browse, { params: { path: posix.join(root, missing) } });
  expect(inside.status()).toBe(404);
  expect(await inside.json()).toEqual({ error: "not_found", code: "not_found" });

  if (root !== "/") {
    const outside = await request.get(browse, { params: { path: posix.join(root, "..", missing) } });
    expect(outside.status()).toBe(403);
    expect(await outside.json()).toEqual({ error: "outside_root", code: "outside_root" });
  }
});

test("a rejected source change leaves the stored source and index reference intact", async ({
  request, baseURL, projectRoute,
}, testInfo) => {
  if (!baseURL) throw new Error("A local baseURL is required");
  const { db, project } = projectRoute;
  const where = { id: project.id };
  const select = { repoType: true, repoPath: true, repoStatus: true, lastIndexedSha: true };
  const before = await db.project.update({
    where,
    data: { repoType: "filesystem", repoPath: "/tmp/" + project.slug, lastIndexedSha: "a".repeat(40) },
    select,
  });
  const path = "/api/projects/" + project.id + "/source";
  const response = await request.patch(path, {
    headers: { Origin: new URL(baseURL).origin },
    data: { repoType: "github_pat" },
    maxRedirects: 0,
  });

  expect(await db.project.findUniqueOrThrow({ where, select })).toEqual(before);
  if (testInfo.project.name === "no-auth") {
    expect(response.status()).toBe(307);
    const login = new URL(response.headers().location, baseURL);
    expect(login.pathname).toBe("/auth/login");
    expect(login.searchParams.get("callbackUrl")).toBe(path);
    return;
  }
  expect(response.status()).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "Validation failed",
    errors: { fieldErrors: { repoPath: [expect.stringContaining("GitHub URL")] } },
  });
});

test("quality review help explains the evidence rule and links back on mobile", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(help);
  if (testInfo.project.name === "no-auth") {
    await expect(page).toHaveURL(/\/auth\/login\?/);
    expect(new URL(page.url()).searchParams.get("callbackUrl")).toBe(help);
    return;
  }

  const main = page.getByRole("main");
  await expect(main.getByText(/weak evidence .*reviewer quotes the code that contradicts it/)).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await main.getByRole("link", { name: "Back to dashboard" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
});

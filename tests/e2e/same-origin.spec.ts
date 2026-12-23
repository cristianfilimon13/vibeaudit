import { expect, test } from "./fixtures";

// A state-changing request from another origin never reaches the route
// handler, even with a valid session cookie: the proxy answers 403
// ORIGIN_MISMATCH. The same request from the instance origin goes through to
// the handler, which then refuses the empty body on its own terms.

const INSTANCE_ORIGIN = "http://localhost:3135";

test.describe("same-origin rule", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "storageState", "Needs the stored session.");
  });

  test("refuses a signed-in POST from another origin", async ({ page }) => {
    // The stored session works: a read from the same browser succeeds.
    const read = await page.request.get("/api/projects");
    expect(read.status()).toBe(200);

    const response = await page.request.post("/api/projects", {
      data: {},
      headers: { Origin: "https://evil.example" },
    });

    expect(response.status()).toBe(403);
    expect(await response.json()).toEqual({ error: "ORIGIN_MISMATCH" });
  });

  test("lets a signed-in POST from the instance origin reach the handler", async ({ page }) => {
    const response = await page.request.post("/api/projects", {
      data: {},
      headers: { Origin: INSTANCE_ORIGIN },
    });

    const body = (await response.json()) as { error?: unknown };
    expect(body.error).not.toBe("ORIGIN_MISMATCH");
    // The empty body fails validation, so no project is created.
    expect(response.status()).toBe(400);
  });

  test("lets the app's own fetch through, with the headers the browser sets", async ({ page }) => {
    await page.goto("/dashboard");

    // The browser sets Origin and Sec-Fetch-Site itself; the page cannot.
    const result = await page.evaluate(async () => {
      const response = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      return { status: response.status, body: (await response.json()) as { error?: unknown } };
    });

    expect(result.body.error).not.toBe("ORIGIN_MISMATCH");
    expect(result.status).toBe(400);
  });
});

import { expect, test } from "./fixtures";

// The API is same-origin only and its responses carry per-user data. On a
// real response from the dev server: no CORS header, even for a request that
// names another origin; Cache-Control keeps every API response out of the
// browser cache and out of a reverse proxy or CDN; the pages carry COOP and
// CORP. A route that sets its own Cache-Control (Auth.js does) must still
// answer no-store, whichever of the two values Next.js keeps.

function expectNoStore(cacheControl: string | undefined) {
  expect(cacheControl).toContain("private");
  expect(cacheControl).toContain("no-store");
}

test.describe("API response headers, without a session", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "no-auth", "Checks the responses without a cookie.");
  });

  test("health answers no-store and no CORS header to another origin", async ({ request }) => {
    const response = await request.get("/api/health", {
      headers: { Origin: "https://evil.example" },
    });

    expect(response.status()).toBe(200);
    const headers = response.headers();
    expectNoStore(headers["cache-control"]);
    expect(Object.keys(headers).filter((name) => name.startsWith("access-control-"))).toEqual(
      [],
    );
  });

  test("the Auth.js provider list answers no-store", async ({ request }) => {
    const response = await request.get("/api/auth/providers", { maxRedirects: 0 });

    expect(response.status()).toBe(200);
    expectNoStore(response.headers()["cache-control"]);
  });

  test("the Auth.js sign-out route answers no-store", async ({ request }) => {
    // No redirect is followed: the check is on the /api response itself.
    const response = await request.get("/api/auth/signout", { maxRedirects: 0 });

    expect(response.status()).toBeLessThan(500);
    expectNoStore(response.headers()["cache-control"]);
  });

  test("the sign-in page carries COOP and CORP", async ({ request }) => {
    const response = await request.get("/auth/login", { maxRedirects: 0 });

    expect(response.status()).toBe(200);
    const headers = response.headers();
    expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
    expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
  });
});

test.describe("API response headers, with a session", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "storageState", "Needs the stored session.");
  });

  test("a signed-in API read answers no-store", async ({ request }) => {
    const response = await request.get("/api/projects", { maxRedirects: 0 });

    expect(response.status()).toBe(200);
    expectNoStore(response.headers()["cache-control"]);
  });
});

// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The proxy (src/proxy.ts) is the only gate before a route, and
// src/lib/public-surfaces.ts plus the proxy name the public paths. The Auth.js
// config keeps no second list and no gate callback nothing calls.
describe("auth config", () => {
  it("has no authorized callback", async () => {
    const authConfig = (await import("@/lib/auth.config")).default;

    expect(authConfig.callbacks).not.toHaveProperty("authorized");
  });

  it("exports the config only", async () => {
    const authConfigModule = await import("@/lib/auth.config");

    expect(Object.keys(authConfigModule)).toEqual(["default"]);
  });

  it("holds no list of public routes", () => {
    const source = readFileSync(
      join(process.cwd(), "src", "lib", "auth.config.ts"),
      "utf8"
    );

    expect(source).not.toMatch(/publicRoutes|publicApiRoutes|isPublicRoute/);
    expect(source).not.toContain("/auth/register");
    expect(source).not.toContain("/api/webhooks");
  });
});

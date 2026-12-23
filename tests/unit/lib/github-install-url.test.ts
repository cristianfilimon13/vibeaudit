import { describe, expect, it } from "vitest";

import { buildInstallUrl } from "@/lib/github/install-url";

describe("buildInstallUrl", () => {
  it("builds the installations/new URL with the return path as state", () => {
    expect(buildInstallUrl("example-app", "/projects/new")).toBe(
      "https://github.com/apps/example-app/installations/new?state=%2Fprojects%2Fnew"
    );
  });

  it("encodes a slug with special characters into one path segment", () => {
    const result = new URL(buildInstallUrl("my app/ü?#", "/settings"));

    expect(result.origin).toBe("https://github.com");
    expect(result.pathname).toBe(
      "/apps/my%20app%2F%C3%BC%3F%23/installations/new"
    );
    expect(result.searchParams.get("state")).toBe("/settings");
  });

  it("keeps a # in returnTo inside the state parameter", () => {
    const url = buildInstallUrl("example-app", "/settings?tab=1#integrations");
    const result = new URL(url);

    expect(url).toBe(
      "https://github.com/apps/example-app/installations/new?state=%2Fsettings%3Ftab%3D1%23integrations"
    );
    expect(result.hash).toBe("");
    expect(result.searchParams.get("state")).toBe("/settings?tab=1#integrations");
  });
});

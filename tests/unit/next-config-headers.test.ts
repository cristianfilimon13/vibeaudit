// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";

import nextConfig from "../../next.config";

// Only the app's own pages call the API, from the same origin, and its
// responses carry per-user data. So the config sends no CORS header, tells
// every cache to keep no API response, and keeps the pages out of reach of
// other origins.

type HeaderBlock = {
  source: string;
  headers: { key: string; value: string }[];
};

async function headerBlocks(): Promise<HeaderBlock[]> {
  if (!nextConfig.headers) throw new Error("next.config.ts has no headers()");
  return nextConfig.headers();
}

async function headersFor(source: string): Promise<Map<string, string>> {
  const block = (await headerBlocks()).find((entry) => entry.source === source);
  if (!block) throw new Error(`next.config.ts has no headers block for ${source}`);
  return new Map(block.headers.map(({ key, value }) => [key.toLowerCase(), value]));
}

const savedEnv = {
  AUTH_URL: process.env.AUTH_URL,
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
};

function restoreEnv(name: keyof typeof savedEnv) {
  const value = savedEnv[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  restoreEnv("AUTH_URL");
  restoreEnv("NEXT_PUBLIC_APP_URL");
});

describe("next.config headers", () => {
  it("marks every API response private and no-store", async () => {
    const api = await headersFor("/api/(.*)");

    expect(api.get("cache-control")).toBe("private, no-store");
  });

  it("sends no CORS header on any path", async () => {
    const keys = (await headerBlocks()).flatMap((block) =>
      block.headers.map(({ key }) => key.toLowerCase()),
    );

    expect(keys.filter((key) => key.startsWith("access-control-"))).toEqual([]);
  });

  it("isolates every page and resource from other origins", async () => {
    const all = await headersFor("/(.*)");

    expect(all.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(all.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  it("returns the same headers for any instance URL", async () => {
    process.env.AUTH_URL = "https://audit.example.com";
    process.env.NEXT_PUBLIC_APP_URL = "https://audit.example.com";
    const first = await headerBlocks();

    process.env.AUTH_URL = "http://localhost:3135";
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3135";
    const second = await headerBlocks();

    expect(second).toEqual(first);
  });
});

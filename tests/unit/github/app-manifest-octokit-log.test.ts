import { afterEach, describe, expect, it, vi } from "vitest";

// Runs the real Octokit (no @octokit/rest mock). Its request-log plugin writes
// "<METHOD> <path> - <status>" through octokit.log, whose default error sink is
// console.error. For the manifest conversion the path carries the one-time
// code, which still works after a 5xx, so that line must never be written.
//
// @octokit/core binds console.error and console.warn when it loads, so the
// spies go in before any import.
const consoleSpies = vi.hoisted(() => ({
  error: vi.spyOn(console, "error").mockImplementation(() => {}),
  warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { convertManifestCode } from "@/lib/github/app-manifest";

const CODE = "manifest-code-must-not-leak";

function printed(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
}

afterEach(() => {
  vi.unstubAllGlobals();
  consoleSpies.error.mockClear();
  consoleSpies.warn.mockClear();
});

describe("convertManifestCode with the real Octokit", () => {
  it("does not print the code when GitHub answers 502", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ message: "Bad Gateway" }), {
          status: 502,
          headers: { "content-type": "application/json" },
        })
      )
    );

    const outcome = await convertManifestCode(CODE);

    expect(outcome).toEqual({ ok: false, reason: "GITHUB_UNAVAILABLE" });
    expect(printed(consoleSpies.error)).not.toContain(CODE);
    expect(printed(consoleSpies.warn)).not.toContain(CODE);
  });

  it("does not print the code when a failed answer carries a Deprecation header", async () => {
    // @octokit/request has its own logger (request.log, else console) and
    // warns "<METHOD> <url> is deprecated" on any response with this header.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ message: "Bad Gateway" }), {
          status: 502,
          headers: {
            "content-type": "application/json",
            deprecation: "true",
            sunset: "Wed, 01 Dec 2027 00:00:00 GMT",
          },
        })
      )
    );

    const outcome = await convertManifestCode(CODE);

    expect(outcome).toEqual({ ok: false, reason: "GITHUB_UNAVAILABLE" });
    expect(printed(consoleSpies.error)).not.toContain(CODE);
    expect(printed(consoleSpies.warn)).not.toContain(CODE);
  });

  it(
    "gives up on a stalled conversion instead of leaving the page pending",
    async () => {
      // A fetch that answers only by aborting: without a signal it never settles.
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(init.signal?.reason)
              );
            })
        )
      );

      const outcome = await convertManifestCode(CODE, { timeoutMs: 50 });

      expect(outcome).toEqual({ ok: false, reason: "GITHUB_UNAVAILABLE" });
      expect(printed(consoleSpies.error)).not.toContain(CODE);
    },
    2_000
  );
});

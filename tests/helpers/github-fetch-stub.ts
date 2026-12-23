/**
 * GitHub's HTTP answers for the seam tests of the access check. The stub
 * replaces `globalThis.fetch`, which the deadline fetch of every GitHub client
 * reads at call time, so the real Octokit, the real token read and the real
 * failure mapping run. A call to any URL the test did not list throws: no test
 * reaches the network.
 *
 * The user's token and the installation's token read the same URLs. The stub
 * tells them apart by the Authorization header.
 */
import { Octokit } from "@octokit/rest";
import { vi } from "vitest";

import { createGithubFetch } from "@/lib/github/fetch-deadline";

export const GITHUB_USER_TOKEN = "gho_user";
export const GITHUB_INSTALLATION_TOKEN = "ghs_installation";

export const REPO_URL = "https://api.github.com/repos/acme/widget";
export const INSTALLATION_LIST_URL =
  "https://api.github.com/user/installations/4242/repositories?per_page=100";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };
type Token = "user" | "installation";

/** What GitHub answers, per token and URL. `network` makes the transport fail. */
export type GithubRoutes = Partial<Record<Token, Record<string, Answer | "network">>>;

export type GithubCall = { token: Token | "none"; url: string };

function tokenOf(init: RequestInit | undefined): Token | null {
  const authorization = new Headers(init?.headers).get("authorization") ?? "";
  if (authorization.endsWith(GITHUB_USER_TOKEN)) return "user";
  if (authorization.endsWith(GITHUB_INSTALLATION_TOKEN)) return "installation";
  return null;
}

const silentLog = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/**
 * An installation's Octokit on the stubbed fetch, for a mocked
 * `withInstallationAuth`: the real one mints its token with the App's private
 * key and caches it in Redis.
 */
export function installationOctokit(): Octokit {
  return new Octokit({
    auth: GITHUB_INSTALLATION_TOKEN,
    request: { fetch: createGithubFetch() },
    log: silentLog,
  });
}

/** Stubs the global fetch with the routes; returns the calls it received, in order. */
export function stubGithub(routes: GithubRoutes): GithubCall[] {
  const calls: GithubCall[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const token = tokenOf(init);
    calls.push({ token: token ?? "none", url });
    const answer = token ? routes[token]?.[url] : undefined;
    if (answer === undefined) throw new Error(`Unexpected GitHub call: ${token} ${url}`);
    if (answer === "network") throw new TypeError("fetch failed");
    const response = new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json", ...answer.headers },
    });
    Object.defineProperty(response, "url", { value: url });
    return response;
  });
  return calls;
}

export const repoBody = (id: number, isPrivate = true) => ({
  id,
  name: "widget",
  full_name: "acme/widget",
  private: isPrivate,
});

/** Both tokens read repository 101 at the path. */
export const BOTH_READ: GithubRoutes = {
  user: { [REPO_URL]: { status: 200, body: repoBody(101) } },
  installation: { [REPO_URL]: { status: 200, body: repoBody(101) } },
};

/** The refusals GitHub can give, the same for every caller of the check. */
export const GITHUB_REFUSALS: Array<[string, GithubRoutes, "access" | "unavailable"]> = [
  ["the user's token gets a 404", { user: { [REPO_URL]: { status: 404, body: { message: "Not Found" } } } }, "access"],
  [
    "the user's token gets a plain 403",
    { user: { [REPO_URL]: { status: 403, body: { message: "Resource not accessible" } } } },
    "access",
  ],
  [
    "the repository is public and the installation does not list it for the user",
    {
      user: {
        [REPO_URL]: { status: 200, body: repoBody(101, false) },
        [INSTALLATION_LIST_URL]: {
          status: 200,
          body: { total_count: 1, repositories: [repoBody(555, false)] },
        },
      },
    },
    "access",
  ],
  [
    "the installation's token gets a 404",
    {
      user: { [REPO_URL]: { status: 200, body: repoBody(101) } },
      installation: { [REPO_URL]: { status: 404, body: { message: "Not Found" } } },
    },
    "access",
  ],
  [
    "the installation's token reads another repository at the path",
    {
      user: { [REPO_URL]: { status: 200, body: repoBody(101) } },
      installation: { [REPO_URL]: { status: 200, body: repoBody(999) } },
    },
    "access",
  ],
  ["GitHub answers a 502", { user: { [REPO_URL]: { status: 502, body: { message: "Bad Gateway" } } } }, "unavailable"],
  [
    "GitHub sends a secondary rate limit as a 403",
    {
      user: {
        [REPO_URL]: { status: 403, body: { message: "You have exceeded a secondary rate limit." } },
      },
    },
    "unavailable",
  ],
  ["the network fails", { user: { [REPO_URL]: "network" } }, "unavailable"],
];

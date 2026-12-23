// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

// The access check for a GitHub App repository: the installation step reads the
// database, then the user token and the installation token read the repository
// on GitHub. No test reaches GitHub: Prisma, the user-token runner and the
// installation runner are mocked, and the runners hand the check a real Octokit
// on a stubbed transport, so routes, pagination and HTTP errors are real.

const mocks = vi.hoisted(() => ({
  projectFindFirst: vi.fn(),
  installationFindFirst: vi.fn(),
  withGithubUserOctokit: vi.fn(),
  withInstallationAuth: vi.fn(),
  getInstallationToken: vi.fn(),
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    apiError: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: { findFirst: mocks.projectFindFirst },
    githubInstallation: { findFirst: mocks.installationFindFirst },
  },
}));
vi.mock("@/lib/github/user-token", () => ({
  withGithubUserOctokit: mocks.withGithubUserOctokit,
}));
vi.mock("@/lib/github/app-client", () => ({
  withInstallationAuth: mocks.withInstallationAuth,
  getInstallationToken: mocks.getInstallationToken,
}));
vi.mock("@/lib/logger", () => ({ log: mocks.log }));
// Break the @/lib/api/helpers → @/lib/auth → next-auth import chain. The
// response helpers are plain NextResponse.json wrappers.
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

import { Octokit } from "@octokit/rest";

import { getCredentialForProject } from "@/lib/github/credentials";
import { SourceDisconnectedError } from "@/lib/github/errors";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import {
  checkCandidateGithubAccess,
  checkProjectGithubAccess,
  githubAccessErrorResponse,
} from "@/lib/github/repo-access";

const OWNER_ID = "user-owner";
const OTHER_USER_ID = "user-other";
const PROJECT_ID = "project-1";
const INSTALLATION_DB_ID = "installation-row-1";
const INSTALLATION_ID = 4242n;
const REPO_ID = 101n;
const REPO_PATH = "https://github.com/acme/widget";

const API = "https://api.github.com";
const REPO_URL = `${API}/repos/acme/widget`;
const LIST_URL = `${API}/user/installations/4242/repositories?per_page=100`;
const LIST_PAGE_2_URL = `${LIST_URL}&page=2`;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

type Routes = Record<string, () => Response>;

let userRoutes: Routes = {};
let installationRoutes: Routes = {};

function serve(routes: Routes, input: RequestInfo | URL): Response {
  const url = input instanceof Request ? input.url : String(input);
  const route = routes[url];
  if (!route) throw new Error(`Unexpected GitHub call: ${url}`);
  // A built Response has an empty `url`; the paginator parses it on the last page.
  const response = route();
  Object.defineProperty(response, "url", { value: url });
  return response;
}

const userFetch = vi.fn(async (input: RequestInfo | URL) => serve(userRoutes, input));
const installationFetch = vi.fn(async (input: RequestInfo | URL) =>
  serve(installationRoutes, input)
);

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

function octokitOn(transport: typeof userFetch): Octokit {
  return new Octokit({ request: { fetch: transport }, log: silentLog });
}

function json(status: number, data: unknown, headers: Record<string, string> = {}) {
  return () =>
    new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function repoBody(overrides: { id?: number; private?: boolean } = {}) {
  return {
    id: Number(REPO_ID),
    name: "widget",
    full_name: "acme/widget",
    private: true,
    ...overrides,
  };
}

function listPage(ids: number[], nextUrl?: string) {
  return json(
    200,
    { total_count: ids.length, repositories: ids.map((id) => ({ id, name: `repo-${id}` })) },
    nextUrl ? { link: `<${nextUrl}>; rel="next"` } : {}
  );
}

type ProjectRow = {
  userId: string;
  repoType: string;
  repoPath: string;
  githubRepoId: bigint | null;
  disconnectedAt: Date | null;
  disconnectReason: string | null;
  installation: {
    installationId: bigint;
    userId: string;
    suspendedAt: Date | null;
    deletedAt: Date | null;
  } | null;
};

function appProject(overrides: Partial<ProjectRow> = {}): ProjectRow {
  return {
    userId: OWNER_ID,
    repoType: "github_app",
    repoPath: REPO_PATH,
    githubRepoId: REPO_ID,
    disconnectedAt: null,
    disconnectReason: null,
    installation: {
      installationId: INSTALLATION_ID,
      userId: OWNER_ID,
      suspendedAt: null,
      deletedAt: null,
    },
    ...overrides,
  };
}

function ownedInstallation(overrides: Partial<ProjectRow["installation"] & object> = {}) {
  return { ...appProject().installation!, ...overrides };
}

function refused(code: string, status = 409, reason?: string) {
  return { ok: false, failure: reason ? { code, status, reason } : { code, status } };
}

function expectNoGithubCall() {
  expect(mocks.withGithubUserOctokit).not.toHaveBeenCalled();
  expect(mocks.withInstallationAuth).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  userRoutes = { [REPO_URL]: json(200, repoBody()) };
  installationRoutes = { [REPO_URL]: json(200, repoBody()) };
  mocks.withGithubUserOctokit.mockImplementation(
    async (_userId: string, fn: (octokit: Octokit) => Promise<unknown>) => ({
      ok: true,
      value: await fn(octokitOn(userFetch)),
    })
  );
  mocks.withInstallationAuth.mockImplementation(
    async (
      _installationId: bigint,
      _scope: unknown,
      fn: (octokit: Octokit) => Promise<unknown>
    ) => fn(octokitOn(installationFetch))
  );
  mocks.projectFindFirst.mockResolvedValue(appProject());
  mocks.installationFindFirst.mockResolvedValue({
    installationId: INSTALLATION_ID,
    suspendedAt: null,
  });
});

describe("checkProjectGithubAccess", () => {
  it("lets a project without an App source through without a GitHub call", async () => {
    mocks.projectFindFirst.mockResolvedValueOnce(
      appProject({ repoType: "github_pat", installation: null, githubRepoId: null })
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual({ ok: true });
    expect(mocks.projectFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: PROJECT_ID, deletedAt: null } })
    );
    expectNoGithubCall();
  });

  it("lets a missing or deleted project through: the route checks ownership", async () => {
    mocks.projectFindFirst.mockResolvedValueOnce(null);

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual({ ok: true });
    expectNoGithubCall();
  });

  it("reads a disconnect without a stored reason as a removed installation", async () => {
    mocks.projectFindFirst.mockResolvedValueOnce(
      appProject({ disconnectedAt: new Date("2026-12-01T00:00:00Z"), disconnectReason: null })
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("source_disconnected", 409, "INSTALLATION_REMOVED")
    );
    expectNoGithubCall();
  });

  it("returns the stored disconnect reason and calls no GitHub", async () => {
    mocks.projectFindFirst.mockResolvedValueOnce(
      appProject({
        disconnectedAt: new Date("2026-12-01T00:00:00Z"),
        disconnectReason: "REPO_REMOVED",
      })
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("source_disconnected", 409, "REPO_REMOVED")
    );
    expectNoGithubCall();
  });

  it.each([
    ["missing", null],
    ["soft-deleted", ownedInstallation({ deletedAt: new Date("2026-12-01T00:00:00Z") })],
  ])("reads a %s installation as a removed installation", async (_label, installation) => {
    mocks.projectFindFirst.mockResolvedValueOnce(appProject({ installation }));

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("source_disconnected", 409, "INSTALLATION_REMOVED")
    );
    expectNoGithubCall();
  });

  it("refuses an installation of another user with installation_not_owned", async () => {
    mocks.projectFindFirst.mockResolvedValueOnce(
      appProject({ installation: ownedInstallation({ userId: OTHER_USER_ID }) })
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("installation_not_owned")
    );
    expectNoGithubCall();
  });

  it("checks the owner before the suspension, like getCredentialForProject", async () => {
    mocks.projectFindFirst.mockResolvedValueOnce(
      appProject({
        installation: ownedInstallation({
          userId: OTHER_USER_ID,
          suspendedAt: new Date("2026-12-01T00:00:00Z"),
        }),
      })
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("installation_not_owned")
    );
  });

  it("refuses a suspended installation with installation_suspended", async () => {
    mocks.projectFindFirst.mockResolvedValueOnce(
      appProject({
        installation: ownedInstallation({ suspendedAt: new Date("2026-12-01T00:00:00Z") }),
      })
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("installation_suspended")
    );
    expectNoGithubCall();
  });

  it("refuses a project without a stored repository id as a changed repository", async () => {
    mocks.projectFindFirst.mockResolvedValueOnce(appProject({ githubRepoId: null }));

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_repo_changed")
    );
    expectNoGithubCall();
  });

  it("refuses a repo path that does not parse as a GitHub repository", async () => {
    mocks.projectFindFirst.mockResolvedValueOnce(
      appProject({ repoPath: "https://gitlab.com/acme/widget" })
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_access_lost")
    );
    expectNoGithubCall();
  });

  it("passes a private repository that the owner and the installation both see", async () => {
    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual({ ok: true });

    expect(mocks.withGithubUserOctokit).toHaveBeenCalledWith(OWNER_ID, expect.any(Function));
    // The installation reads the project's repository on a token for that
    // repository only.
    expect(mocks.withInstallationAuth).toHaveBeenCalledWith(
      INSTALLATION_ID,
      { kind: "repository", repositoryId: REPO_ID },
      expect.any(Function),
      { projectId: PROJECT_ID }
    );
    expect(userFetch.mock.calls.map(([url]) => String(url))).toEqual([REPO_URL]);
    expect(installationFetch.mock.calls.map(([url]) => String(url))).toEqual([REPO_URL]);
  });

  it("refuses with github_not_linked when the owner has no GitHub account", async () => {
    mocks.withGithubUserOctokit.mockResolvedValueOnce({ ok: false, reason: "github_not_linked" });

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_not_linked")
    );
    expect(mocks.withInstallationAuth).not.toHaveBeenCalled();
  });

  it("refuses with github_reauth_required when the owner's token cannot be renewed", async () => {
    mocks.withGithubUserOctokit.mockResolvedValueOnce({
      ok: false,
      reason: "github_reauth_required",
    });

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_reauth_required")
    );
    expect(mocks.withInstallationAuth).not.toHaveBeenCalled();
  });

  it("refuses with github_access_lost when the owner's token gets a 404", async () => {
    userRoutes[REPO_URL] = json(404, { message: "Not Found" });

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_access_lost")
    );
    expect(mocks.withInstallationAuth).not.toHaveBeenCalled();
  });

  it("refuses with github_access_lost on a 403 without a rate-limit sign", async () => {
    userRoutes[REPO_URL] = json(
      403,
      { message: "Resource not accessible by integration" },
      { "x-ratelimit-remaining": "4999" }
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_access_lost")
    );
  });

  it("answers 503 github_unavailable on a 403 with x-ratelimit-remaining: 0", async () => {
    userRoutes[REPO_URL] = json(
      403,
      { message: "API rate limit exceeded" },
      { "x-ratelimit-remaining": "0" }
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_unavailable", 503)
    );
    expect(mocks.withInstallationAuth).not.toHaveBeenCalled();
  });

  it("refuses with github_repo_changed when the path answers with another id", async () => {
    userRoutes[REPO_URL] = json(200, repoBody({ id: 999 }));

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_repo_changed")
    );
    expect(mocks.withInstallationAuth).not.toHaveBeenCalled();
  });

  it("refuses a public repository that the owner's installation list does not hold", async () => {
    userRoutes = {
      [REPO_URL]: json(200, repoBody({ private: false })),
      [LIST_URL]: listPage([1, 2], LIST_PAGE_2_URL),
      [LIST_PAGE_2_URL]: listPage([3]),
    };

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_access_lost")
    );
    expect(userFetch.mock.calls.map(([url]) => String(url))).toEqual([
      REPO_URL,
      LIST_URL,
      LIST_PAGE_2_URL,
    ]);
    expect(mocks.withInstallationAuth).not.toHaveBeenCalled();
  });

  it("passes a public repository found on the second page of the installation list", async () => {
    userRoutes = {
      [REPO_URL]: json(200, repoBody({ private: false })),
      [LIST_URL]: listPage([1, 2], LIST_PAGE_2_URL),
      [LIST_PAGE_2_URL]: listPage([Number(REPO_ID)]),
    };

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual({ ok: true });
    expect(userFetch.mock.calls.map(([url]) => String(url))).toEqual([
      REPO_URL,
      LIST_URL,
      LIST_PAGE_2_URL,
    ]);
    expect(mocks.withInstallationAuth).toHaveBeenCalledTimes(1);
  });

  it("stops reading the installation list once it finds the repository", async () => {
    userRoutes = {
      [REPO_URL]: json(200, repoBody({ private: false })),
      [LIST_URL]: listPage([Number(REPO_ID)], LIST_PAGE_2_URL),
    };

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual({ ok: true });
    expect(userFetch.mock.calls.map(([url]) => String(url))).toEqual([REPO_URL, LIST_URL]);
  });

  it("refuses with github_access_lost when the installation token gets a 404", async () => {
    installationRoutes[REPO_URL] = json(404, { message: "Not Found" });

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_access_lost")
    );
  });

  it("refuses with github_access_lost when the installation sees another id", async () => {
    installationRoutes[REPO_URL] = json(200, repoBody({ id: 999 }));

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_access_lost")
    );
  });

  it("refuses with github_access_lost when the installation token stays refused", async () => {
    mocks.withInstallationAuth.mockRejectedValueOnce(
      new SourceDisconnectedError(PROJECT_ID, "source_disconnected")
    );

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_access_lost")
    );
    expect(mocks.log.warn).toHaveBeenCalledWith(
      "github_access_check_refused",
      expect.objectContaining({ step: "installation", kind: "installation_token_refused" })
    );
  });

  it.each([
    [
      "the owner's token refresh",
      () => mocks.withGithubUserOctokit.mockRejectedValueOnce(new GithubUnavailableError()),
    ],
    [
      "the installation call",
      () => mocks.withInstallationAuth.mockRejectedValueOnce(new GithubUnavailableError()),
    ],
    [
      "the owner's transport",
      () => {
        userFetch.mockRejectedValueOnce(new GithubUnavailableError("GitHub did not answer"));
      },
    ],
  ])("fails closed with 503 github_unavailable on a GithubUnavailableError in %s", async (
    _label,
    arrange
  ) => {
    arrange();

    await expect(checkProjectGithubAccess(PROJECT_ID)).resolves.toEqual(
      refused("github_unavailable", 503)
    );
    expect(mocks.log.warn).toHaveBeenCalled();
  });

  it("lets an error that is not a GitHub failure reach the caller", async () => {
    const failure = new Error("database connection lost");
    mocks.withGithubUserOctokit.mockRejectedValueOnce(failure);

    await expect(checkProjectGithubAccess(PROJECT_ID)).rejects.toBe(failure);
  });
});

// The clone worker, the manual clone and the fetch read the credential shim; the
// launch and the routes run the access check. One project gets one code.
describe("getCredentialForProject answers with the code of checkProjectGithubAccess", () => {
  const AT = new Date("2026-12-01T00:00:00Z");
  // What `getInstallationToken` throws when GitHub will not mint a token for the
  // repository (404 or 422); `withInstallationAuth` mints through it.
  const mintRefused = () => {
    const refusal = new SourceDisconnectedError(String(INSTALLATION_ID), "source_disconnected");
    mocks.getInstallationToken.mockRejectedValue(refusal);
    mocks.withInstallationAuth.mockRejectedValue(refusal);
  };

  it.each<[string, ProjectRow, (() => void) | null]>([
    [
      "a disconnected project",
      appProject({ disconnectedAt: AT, disconnectReason: "INSTALLATION_REMOVED" }),
      null,
    ],
    ["a deleted installation", appProject({ installation: ownedInstallation({ deletedAt: AT }) }), null],
    [
      "another user's installation",
      appProject({ installation: ownedInstallation({ userId: OTHER_USER_ID }) }),
      null,
    ],
    [
      "a suspended installation",
      appProject({ installation: ownedInstallation({ suspendedAt: AT }) }),
      null,
    ],
    ["no stored repository id", appProject({ githubRepoId: null }), null],
    ["a repository GitHub mints no token for", appProject(), mintRefused],
  ])("%s", async (_label, row, arrange) => {
    mocks.projectFindFirst.mockResolvedValue({
      id: PROJECT_ID,
      ...row,
      user: { githubTokenEncrypted: null },
    });
    arrange?.();

    const access = await checkProjectGithubAccess(PROJECT_ID);
    const credential = await getCredentialForProject(PROJECT_ID);

    if (access.ok) throw new Error("the access check let the project through");
    expect(credential).toEqual({ kind: "disconnected", reason: access.failure.code });
  });
});

describe("checkCandidateGithubAccess", () => {
  const candidate = {
    userId: OWNER_ID,
    installationDbId: INSTALLATION_DB_ID,
    repoPath: REPO_PATH,
  };

  it("ignores the disconnect of the project it repairs", async () => {
    mocks.projectFindFirst.mockResolvedValue(
      appProject({
        disconnectedAt: new Date("2026-12-01T00:00:00Z"),
        disconnectReason: "INSTALLATION_NOT_OWNED",
      })
    );

    await expect(
      checkCandidateGithubAccess({ ...candidate, expectedRepoId: REPO_ID })
    ).resolves.toEqual({ ok: true, repoId: REPO_ID });
    expect(mocks.projectFindFirst).not.toHaveBeenCalled();
    expect(mocks.installationFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: INSTALLATION_DB_ID, userId: OWNER_ID, deletedAt: null },
      })
    );
    expect(mocks.withGithubUserOctokit).toHaveBeenCalledWith(OWNER_ID, expect.any(Function));
    // A new source has no repository id GitHub vouched for yet: the token covers
    // the installation, read-only.
    expect(mocks.withInstallationAuth).toHaveBeenCalledWith(
      INSTALLATION_ID,
      { kind: "installation" },
      expect.any(Function),
      { projectId: undefined }
    );
  });

  it("takes the repository id from GitHub when no id is expected", async () => {
    userRoutes[REPO_URL] = json(200, repoBody({ id: 777 }));
    installationRoutes[REPO_URL] = json(200, repoBody({ id: 777 }));

    await expect(checkCandidateGithubAccess(candidate)).resolves.toEqual({
      ok: true,
      repoId: 777n,
    });
    expect(mocks.withInstallationAuth).toHaveBeenCalledWith(
      INSTALLATION_ID,
      { kind: "installation" },
      expect.any(Function),
      { projectId: undefined }
    );
  });

  it("refuses with github_repo_changed when the path answers with an unexpected id", async () => {
    await expect(
      checkCandidateGithubAccess({ ...candidate, expectedRepoId: 555n })
    ).resolves.toEqual(refused("github_repo_changed"));
  });

  it("refuses an installation the user does not own with installation_not_owned", async () => {
    mocks.installationFindFirst.mockResolvedValueOnce(null);

    await expect(checkCandidateGithubAccess(candidate)).resolves.toEqual(
      refused("installation_not_owned")
    );
    expectNoGithubCall();
  });

  it("refuses a suspended installation with installation_suspended", async () => {
    mocks.installationFindFirst.mockResolvedValueOnce({
      installationId: INSTALLATION_ID,
      suspendedAt: new Date("2026-12-01T00:00:00Z"),
    });

    await expect(checkCandidateGithubAccess(candidate)).resolves.toEqual(
      refused("installation_suspended")
    );
    expectNoGithubCall();
  });
});

describe("githubAccessErrorResponse", () => {
  it("answers a refusal with a disconnect reason as 409 with the reason in the body", async () => {
    const response = githubAccessErrorResponse({
      code: "source_disconnected",
      status: 409,
      reason: "REPO_REMOVED",
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "source_disconnected",
      reason: "REPO_REMOVED",
    });
  });

  it("answers a refusal without a reason as 409 with the code only", async () => {
    const response = githubAccessErrorResponse({ code: "github_access_lost", status: 409 });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "github_access_lost" });
  });

  it("answers github_unavailable as 503", async () => {
    const response = githubAccessErrorResponse({ code: "github_unavailable", status: 503 });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "github_unavailable" });
  });
});

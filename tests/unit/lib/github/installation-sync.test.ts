// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The sync claims an installation only for a user whose GitHub token lists it,
// and it never moves a row to a new owner. Every GitHub call runs on the real
// user-token path and the real Octokit, over a stubbed global fetch: no test
// reaches GitHub. Prisma is an in-memory fake, so each test reads the rows the
// sync leaves behind.

const fake = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  type Where = Record<string, unknown>;

  function matches(row: Row, where: Where = {}): boolean {
    return Object.entries(where).every(([field, condition]) => {
      if (field === "OR") return (condition as Where[]).some((branch) => matches(row, branch));
      if (condition !== null && typeof condition === "object" && !(condition instanceof Date)) {
        const set = condition as { in?: unknown[]; notIn?: unknown[]; lt?: Date };
        if (set.in) return set.in.includes(row[field]);
        if (set.notIn) return !set.notIn.includes(row[field]);
        // SQL: NULL < x is not true.
        if (set.lt) {
          const value = row[field];
          return value instanceof Date && value.getTime() < set.lt.getTime();
        }
        // A compound unique key, e.g. `userId_provider`.
        return matches(row, condition as Where);
      }
      return (row[field] ?? null) === condition;
    });
  }

  let sequence = 0;
  const updates: Row[] = [];

  function table(uniqueFields: string[]) {
    const rows: Row[] = [];
    const copy = (row: Row) => ({ ...row });
    const find = (where: Where) => rows.find((row) => matches(row, where));
    const conflicts = (data: Row) =>
      rows.some((row) =>
        uniqueFields.some((field) => data[field] !== undefined && row[field] === data[field])
      );
    const insert = (data: Row) => {
      sequence += 1;
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, sequence));
      const row: Row = {
        id: `row-${sequence}`,
        createdAt: at,
        updatedAt: at,
        deletedAt: null,
        ...data,
      };
      rows.push(row);
      return row;
    };
    const apply = (row: Row, data: Row) => {
      updates.push(data);
      Object.assign(row, data);
    };

    return {
      rows,
      seed: (data: Row) => insert(data),
      findMany: async (
        args: { where?: Where; orderBy?: unknown; take?: number; select?: Record<string, boolean> } = {}
      ) => {
        const found = rows.filter((row) => matches(row, args.where));
        if (args.orderBy) {
          found.sort((a, b) => (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime());
        }
        const picked = found.slice(0, args.take ?? found.length).map(copy);
        const select = args.select;
        if (!select) return picked;
        return picked.map((row) =>
          Object.fromEntries(Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key]]))
        );
      },
      findFirst: async ({ where }: { where: Where }) => {
        const row = find(where);
        return row ? copy(row) : null;
      },
      findUnique: async ({ where }: { where: Where }) => {
        const row = find(where);
        return row ? copy(row) : null;
      },
      create: async ({ data }: { data: Row }) => {
        if (conflicts(data)) throw new Error("Unique constraint failed");
        return copy(insert(data));
      },
      createMany: async ({ data, skipDuplicates }: { data: Row[]; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const item of data) {
          if (conflicts(item)) {
            if (skipDuplicates) continue;
            throw new Error("Unique constraint failed");
          }
          insert(item);
          count += 1;
        }
        return { count };
      },
      update: async ({ where, data }: { where: Where; data: Row }) => {
        const row = find(where);
        if (!row) throw new Error("Record to update not found");
        apply(row, data);
        return copy(row);
      },
      updateMany: async ({ where, data }: { where: Where; data: Row }) => {
        const found = rows.filter((row) => matches(row, where));
        for (const row of found) apply(row, data);
        return { count: found.length };
      },
      updateManyAndReturn: async ({
        where,
        data,
        select,
      }: {
        where: Where;
        data: Row;
        select: Record<string, boolean>;
      }) => {
        const found = rows.filter((row) => matches(row, where));
        for (const row of found) apply(row, data);
        return found.map((row) =>
          Object.fromEntries(Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key]]))
        );
      },
      upsert: async ({ where, create, update }: { where: Where; create: Row; update: Row }) => {
        const row = find(where);
        if (row) {
          apply(row, update);
          return copy(row);
        }
        return copy(insert(create));
      },
    };
  }

  const githubInstallation = table(["installationId"]);
  const project = table([]);
  const account = table([]);

  return {
    githubInstallation,
    project,
    account,
    updates,
    reset() {
      sequence = 0;
      updates.length = 0;
      githubInstallation.rows.length = 0;
      project.rows.length = 0;
      account.rows.length = 0;
    },
    snapshot() {
      return structuredClone({
        installations: githubInstallation.rows,
        projects: project.rows,
        accounts: account.rows,
      });
    },
  };
});

vi.mock("@/lib/prisma", () => {
  const client = {
    githubInstallation: fake.githubInstallation,
    project: fake.project,
    account: fake.account,
  };
  return {
    prisma: {
      ...client,
      $transaction: async (fn: (tx: typeof client) => unknown) => fn(client),
    },
  };
});

const mockWithInstallationAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/app-client", () => ({
  withInstallationAuth: (...args: unknown[]) => mockWithInstallationAuth(...args),
}));

const mockSendSourceDisconnectedEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notifications/send-source-disconnected-email", () => ({
  sendSourceDisconnectedEmail: (...args: unknown[]) =>
    mockSendSourceDisconnectedEmail(...args),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiError: vi.fn() },
}));
vi.mock("@/lib/crypto/token-encryption", () => ({ maskToken: () => "ghu_***" }));

import { ProjectDisconnectReason } from "@/generated/prisma";
import { encryptOAuthToken } from "@/lib/crypto/oauth-token-encryption";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import { reconcileInstallationsForUser } from "@/lib/github/installation-sync";

const TEST_AUTH_SECRET = "test-auth-secret-value-for-hkdf-derivation";
const ORIGINAL_AUTH_SECRET = process.env.AUTH_SECRET;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const encoder = new TextEncoder();
const EARLIER = new Date(Date.UTC(2025, 5, 1));

const USER_A = "user-a";
const USER_B = "user-b";
const TOKENS: Record<string, string> = {
  [USER_A]: "ghu_user_a_token",
  [USER_B]: "ghu_user_b_token",
};

type RemoteInstallation = {
  id: number;
  account: { id: number; login: string; type: string };
  suspended_at?: string | null;
};
type RemoteRepository = {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
};

const ACME: RemoteInstallation = {
  id: 111,
  account: { id: 501, login: "acme", type: "Organization" },
};
const OCTOCAT: RemoteInstallation = {
  id: 222,
  account: { id: 502, login: "octocat", type: "User" },
};

function remoteRepo(id: number, fullName: string, isPrivate = true): RemoteRepository {
  return { id, full_name: fullName, default_branch: "main", private: isPrivate };
}

function cachedRepo(id: string, nameWithOwner: string, isPrivate = true) {
  return { id, nameWithOwner, defaultBranch: "main", private: isPrivate };
}

function linkAccount(userId: string, accessToken = encryptOAuthToken(TOKENS[userId])) {
  fake.account.seed({
    userId,
    provider: "github",
    access_token: accessToken,
    refresh_token: null,
    expires_at: null,
  });
}

function seedInstallation(data: {
  installationId: bigint;
  userId: string;
  accountLogin?: string;
  repositories?: unknown[];
  suspendedAt?: Date | null;
  deletedAt?: Date | null;
  listedAt?: Date | null;
}) {
  return fake.githubInstallation.seed({
    accountLogin: "acme",
    accountType: "Organization",
    accountId: 501n,
    repositories: [],
    repositoriesSyncedAt: EARLIER,
    suspendedAt: null,
    deletedAt: null,
    ...data,
  });
}

function seedProject(data: {
  name: string;
  userId: string;
  installationId: string;
  disconnectedAt?: Date | null;
  disconnectReason?: ProjectDisconnectReason | null;
}) {
  return fake.project.seed({
    disconnectedAt: null,
    disconnectReason: null,
    ...data,
  });
}

function installationRow(installationId: bigint) {
  return fake.githubInstallation.rows.find((row) => row.installationId === installationId);
}

function projectRow(id: unknown) {
  return fake.project.rows.find((row) => row.id === id);
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** 200 headers at once, then a body that never ends. */
function stalledBody(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"total_count":1,"installations":[{"id":111'));
    },
  });
  return new Response(body, { status: 200, headers: JSON_HEADERS });
}

type Transport = (url: URL, init?: RequestInit) => Response | Promise<Response>;

function stubFetch(transport: Transport) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await transport(new URL(urlOf(input)), init);
    // A built Response has an empty `url`; the paginator parses it on the last page.
    Object.defineProperty(response, "url", { value: urlOf(input) });
    return response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const REPOSITORIES_PATH = /^\/user\/installations\/(\d+)\/repositories$/;

/** GitHub as one user's token sees it: their installations and, per installation, their repositories. */
function stubGithub(view: {
  installations: RemoteInstallation[];
  repositories?: Record<number, RemoteRepository[]>;
  onRepositories?: (installationId: number) => Response | void;
}) {
  return stubFetch((url) => {
    if (url.pathname === "/user/installations") {
      return json(200, {
        total_count: view.installations.length,
        installations: view.installations,
      });
    }
    const listed = REPOSITORIES_PATH.exec(url.pathname);
    if (listed) {
      const installationId = Number(listed[1]);
      const answer = view.onRepositories?.(installationId);
      if (answer) return answer;
      const repositories = view.repositories?.[installationId] ?? [];
      return json(200, {
        total_count: repositories.length,
        repository_selection: "selected",
        repositories,
      });
    }
    return json(404, { message: "Not Found" });
  });
}

function requestedPaths(fetchMock: ReturnType<typeof stubFetch>): string[] {
  return fetchMock.mock.calls.map(([input]) => new URL(urlOf(input)).pathname);
}

function authorizations(fetchMock: ReturnType<typeof stubFetch>): Array<string | null> {
  return fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"));
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.reset();
  process.env.AUTH_SECRET = TEST_AUTH_SECRET;
  mockSendSourceDisconnectedEmail.mockResolvedValue({ skipped: false });
  // The installation-wide list: what an installation token would read. The
  // sync must never use it.
  mockWithInstallationAuth.mockImplementation(
    (_installationId: unknown, fn: (octokit: unknown) => unknown) =>
      fn({
        request: vi.fn(),
        paginate: vi.fn().mockResolvedValue([
          remoteRepo(1001, "acme/app"),
          remoteRepo(1999, "acme/everything-in-the-org"),
        ]),
      })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (ORIGINAL_AUTH_SECRET === undefined) {
    delete process.env.AUTH_SECRET;
  } else {
    process.env.AUTH_SECRET = ORIGINAL_AUTH_SECRET;
  }
});

describe("reconcileInstallationsForUser: one fixed owner", () => {
  it("keeps an installation with its owner when another user who sees it syncs", async () => {
    linkAccount(USER_A);
    linkAccount(USER_B);
    seedInstallation({
      installationId: 111n,
      userId: USER_A,
      repositories: [cachedRepo("1001", "acme/app")],
    });
    const fetchMock = stubGithub({
      installations: [ACME],
      repositories: { 111: [remoteRepo(1002, "acme/only-b-sees-this")] },
    });
    const before = fake.snapshot();

    const result = await reconcileInstallationsForUser(USER_B);

    expect(result).toEqual({
      ok: true,
      installations: [],
      skippedOwnedByOther: 1,
      visibleInstallationIds: [111n],
    });
    // The row stays A's, with A's list, untouched.
    expect(fake.snapshot()).toEqual(before);
    // B's token reads only the installation list, never the repositories of A's installation.
    expect(requestedPaths(fetchMock)).toEqual(["/user/installations"]);
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
  });

  it("claims an unowned installation with the repository list of the user's token", async () => {
    linkAccount(USER_B);
    const fetchMock = stubGithub({
      installations: [OCTOCAT],
      repositories: { 222: [remoteRepo(2001, "octocat/tool", false)] },
    });

    const result = await reconcileInstallationsForUser(USER_B);

    const row = installationRow(222n);
    expect(row).toMatchObject({
      userId: USER_B,
      accountLogin: "octocat",
      accountType: "User",
      accountId: 502n,
      repositories: [cachedRepo("2001", "octocat/tool", false)],
      repositoriesSyncedAt: expect.any(Date),
      deletedAt: null,
    });
    expect(result).toEqual({
      ok: true,
      installations: [row],
      skippedOwnedByOther: 0,
      visibleInstallationIds: [222n],
    });
    expect(requestedPaths(fetchMock)).toEqual([
      "/user/installations",
      "/user/installations/222/repositories",
    ]);
    expect(authorizations(fetchMock)).toEqual([
      `token ${TOKENS[USER_B]}`,
      `token ${TOKENS[USER_B]}`,
    ]);
    expect(mockWithInstallationAuth).not.toHaveBeenCalled();
  });

  it("refreshes the owner's row from the owner's token and never writes userId", async () => {
    linkAccount(USER_A);
    seedInstallation({
      installationId: 111n,
      userId: USER_A,
      accountLogin: "acme-before-rename",
      repositories: [cachedRepo("1001", "acme/app")],
    });
    stubGithub({
      installations: [ACME],
      repositories: { 111: [remoteRepo(1001, "acme/app"), remoteRepo(1003, "acme/new")] },
    });

    const result = await reconcileInstallationsForUser(USER_A);

    const row = installationRow(111n);
    expect(row).toMatchObject({
      userId: USER_A,
      accountLogin: "acme",
      repositories: [cachedRepo("1001", "acme/app"), cachedRepo("1003", "acme/new")],
      deletedAt: null,
    });
    expect((row?.repositoriesSyncedAt as Date).getTime()).toBeGreaterThan(EARLIER.getTime());
    expect(result).toEqual({
      ok: true,
      installations: [row],
      skippedOwnedByOther: 0,
      visibleInstallationIds: [111n],
    });
    expect(fake.updates.length).toBeGreaterThan(0);
    expect(fake.updates.filter((data) => "userId" in data)).toEqual([]);
  });

  // The suspension follows GitHub's `suspended_at`, the only evidence of it in
  // the installation list.
  it.each([
    ["lifts the suspension when GitHub reports none", new Date("2026-12-01T00:00:00Z"), null, null],
    [
      "suspends the owner's row when GitHub reports a suspension",
      null,
      "2026-12-02T00:00:00Z",
      new Date("2026-12-02T00:00:00Z"),
    ],
    [
      "creates a suspended row for a suspended installation",
      undefined,
      "2026-12-02T00:00:00Z",
      new Date("2026-12-02T00:00:00Z"),
    ],
  ] as const)("%s", async (_label, seededSuspendedAt, remoteSuspendedAt, expected) => {
    linkAccount(USER_A);
    if (seededSuspendedAt !== undefined) {
      seedInstallation({ installationId: 111n, userId: USER_A, suspendedAt: seededSuspendedAt });
    }
    stubGithub({
      installations: [{ ...ACME, suspended_at: remoteSuspendedAt }],
      repositories: { 111: [remoteRepo(1001, "acme/app")] },
    });

    await reconcileInstallationsForUser(USER_A);

    expect(installationRow(111n)).toMatchObject({
      userId: USER_A,
      suspendedAt: expected,
      repositories: [cachedRepo("1001", "acme/app")],
      deletedAt: null,
    });
  });

  it("brings back a soft-deleted row of the same user; its projects stay disconnected", async () => {
    linkAccount(USER_A);
    const installation = seedInstallation({
      installationId: 111n,
      userId: USER_A,
      repositories: [],
      deletedAt: EARLIER,
    });
    const project = seedProject({
      name: "Podcast CRM",
      userId: USER_A,
      installationId: installation.id as string,
      disconnectedAt: EARLIER,
      disconnectReason: ProjectDisconnectReason.INSTALLATION_REMOVED,
    });
    stubGithub({ installations: [ACME], repositories: { 111: [remoteRepo(1001, "acme/app")] } });

    const result = await reconcileInstallationsForUser(USER_A);

    const row = installationRow(111n);
    expect(row).toMatchObject({
      userId: USER_A,
      deletedAt: null,
      repositories: [cachedRepo("1001", "acme/app")],
    });
    expect(result).toEqual({
      ok: true,
      installations: [row],
      skippedOwnedByOther: 0,
      visibleInstallationIds: [111n],
    });
    expect(projectRow(project.id)).toMatchObject({
      disconnectedAt: EARLIER,
      disconnectReason: ProjectDisconnectReason.INSTALLATION_REMOVED,
    });
  });

  it("leaves a soft-deleted row of another user with its owner", async () => {
    linkAccount(USER_B);
    seedInstallation({
      installationId: 111n,
      userId: USER_A,
      repositories: [cachedRepo("1001", "acme/app")],
      deletedAt: EARLIER,
    });
    const fetchMock = stubGithub({
      installations: [ACME],
      repositories: { 111: [remoteRepo(1001, "acme/app")] },
    });
    const before = fake.snapshot();

    const result = await reconcileInstallationsForUser(USER_B);

    expect(result).toEqual({
      ok: true,
      installations: [],
      skippedOwnedByOther: 1,
      visibleInstallationIds: [111n],
    });
    expect(fake.snapshot()).toEqual(before);
    expect(requestedPaths(fetchMock)).toEqual(["/user/installations"]);
  });

  it("skips an installation that another user claimed while the lists were read", async () => {
    linkAccount(USER_B);
    stubGithub({
      installations: [OCTOCAT],
      repositories: { 222: [remoteRepo(2001, "octocat/tool")] },
      onRepositories: () => {
        // The other user's callback creates the row in the meantime.
        seedInstallation({
          installationId: 222n,
          userId: USER_A,
          accountLogin: "octocat",
          repositories: [cachedRepo("2002", "octocat/a-view")],
        });
      },
    });

    const result = await reconcileInstallationsForUser(USER_B);

    expect(result).toEqual({
      ok: true,
      installations: [],
      skippedOwnedByOther: 1,
      visibleInstallationIds: [222n],
    });
    expect(installationRow(222n)).toMatchObject({
      userId: USER_A,
      repositories: [cachedRepo("2002", "octocat/a-view")],
    });
    expect(fake.githubInstallation.rows).toHaveLength(1);
  });

  // The callback tells "owned by another user" from "not visible" with this
  // list: it must hold every id the user's token sees, claimed or not.
  it("reports every installation id the user's token lists, also one another user owns", async () => {
    linkAccount(USER_B);
    seedInstallation({ installationId: 111n, userId: USER_A });
    seedInstallation({ installationId: 333n, userId: USER_A });
    stubGithub({
      installations: [ACME, OCTOCAT],
      repositories: { 222: [remoteRepo(2001, "octocat/tool")] },
    });

    const result = await reconcileInstallationsForUser(USER_B);

    expect(result).toMatchObject({ ok: true, skippedOwnedByOther: 1 });
    // 333 belongs to another user and the token does not list it.
    expect(result.ok && result.visibleInstallationIds).toEqual([111n, 222n]);
    expect(installationRow(222n)).toMatchObject({ userId: USER_B });
  });
});

describe("reconcileInstallationsForUser: drift", () => {
  it("soft-deletes the owner's missing installation and disconnects only the owner's projects", async () => {
    linkAccount(USER_A);
    const kept = seedInstallation({ installationId: 111n, userId: USER_A });
    const gone = seedInstallation({ installationId: 999n, userId: USER_A });
    const ownerProject = seedProject({
      name: "Podcast CRM",
      userId: USER_A,
      installationId: gone.id as string,
    });
    const alreadyDisconnected = seedProject({
      name: "Old repo",
      userId: USER_A,
      installationId: gone.id as string,
      disconnectedAt: EARLIER,
      disconnectReason: ProjectDisconnectReason.REPO_REMOVED,
    });
    const otherUsersProject = seedProject({
      name: "Someone else's",
      userId: USER_B,
      installationId: gone.id as string,
    });
    const keptProject = seedProject({
      name: "Still fine",
      userId: USER_A,
      installationId: kept.id as string,
    });
    stubGithub({ installations: [ACME], repositories: { 111: [remoteRepo(1001, "acme/app")] } });

    const result = await reconcileInstallationsForUser(USER_A);

    expect(installationRow(999n)?.deletedAt).toEqual(expect.any(Date));
    expect(projectRow(ownerProject.id)).toMatchObject({
      disconnectedAt: expect.any(Date),
      disconnectReason: ProjectDisconnectReason.INSTALLATION_REMOVED,
    });
    expect(projectRow(alreadyDisconnected.id)).toMatchObject({
      disconnectedAt: EARLIER,
      disconnectReason: ProjectDisconnectReason.REPO_REMOVED,
    });
    expect(projectRow(otherUsersProject.id)).toMatchObject({
      disconnectedAt: null,
      disconnectReason: null,
    });
    expect(projectRow(keptProject.id)).toMatchObject({ disconnectedAt: null });
    expect(mockSendSourceDisconnectedEmail).toHaveBeenCalledOnce();
    expect(mockSendSourceDisconnectedEmail).toHaveBeenCalledWith({
      userId: USER_A,
      projects: [{ id: ownerProject.id, name: "Podcast CRM" }],
    });
    expect(result).toEqual({
      ok: true,
      installations: [installationRow(111n)],
      skippedOwnedByOther: 0,
      visibleInstallationIds: [111n],
    });
  });

  it("keeps a row that another reconcile of the same user claimed after this one read GitHub", async () => {
    linkAccount(USER_A);
    let claimedMeanwhile: Record<string, unknown> | undefined;
    stubFetch((url) => {
      if (url.pathname === "/user/installations") {
        // This read predates installation 333. Before this reconcile writes, the
        // callback's reconcile, whose read started later, lists it, claims it
        // and commits.
        claimedMeanwhile = seedInstallation({ installationId: 333n, userId: USER_A });
        claimedMeanwhile.listedAt = new Date(Date.now() + 1_000);
        return json(200, { total_count: 0, installations: [] });
      }
      return json(404, { message: "Not Found" });
    });

    const result = await reconcileInstallationsForUser(USER_A);

    expect(installationRow(333n)).toMatchObject({ userId: USER_A, deletedAt: null });
    expect(result).toEqual({
      ok: true,
      installations: [claimedMeanwhile],
      skippedOwnedByOther: 0,
      visibleInstallationIds: [],
    });
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
  });

  it("removes a missing installation that a webhook wrote while this reconcile read GitHub", async () => {
    linkAccount(USER_A);
    const gone = seedInstallation({ installationId: 999n, userId: USER_A });
    const ownerProject = seedProject({
      name: "Podcast CRM",
      userId: USER_A,
      installationId: gone.id as string,
    });
    stubFetch((url) => {
      if (url.pathname === "/user/installations") {
        // A repository-removal webhook prunes the row's cached list during the
        // read. The write moves `updatedAt`, but no GitHub read listed the row.
        const row = fake.githubInstallation.rows.find((r) => r.id === gone.id);
        if (row) row.updatedAt = new Date(Date.now() + 1_000);
        return json(200, { total_count: 0, installations: [] });
      }
      return json(404, { message: "Not Found" });
    });

    await reconcileInstallationsForUser(USER_A);

    expect(installationRow(999n)?.deletedAt).toEqual(expect.any(Date));
    expect(projectRow(ownerProject.id)).toMatchObject({
      disconnectedAt: expect.any(Date),
      disconnectReason: ProjectDisconnectReason.INSTALLATION_REMOVED,
    });
    expect(mockSendSourceDisconnectedEmail).toHaveBeenCalledOnce();
  });

  it("stamps listedAt with the start of the read that listed the installation", async () => {
    linkAccount(USER_A);
    seedInstallation({ installationId: 111n, userId: USER_A, listedAt: EARLIER });
    stubGithub({
      installations: [ACME, OCTOCAT],
      repositories: { 111: [remoteRepo(1001, "acme/app")], 222: [remoteRepo(2001, "octocat/a")] },
    });
    const before = Date.now();

    await reconcileInstallationsForUser(USER_A);

    const after = Date.now();
    for (const installationId of [111n, 222n]) {
      const listedAt = (installationRow(installationId)?.listedAt as Date).getTime();
      expect(listedAt).toBeGreaterThanOrEqual(before);
      expect(listedAt).toBeLessThanOrEqual(after);
    }
  });

  it("keeps the listedAt of a newer read when an older read of the same user commits later", async () => {
    linkAccount(USER_A);
    const newerRead = new Date(Date.now() + 60_000);
    seedInstallation({ installationId: 111n, userId: USER_A, listedAt: newerRead });
    stubGithub({ installations: [ACME], repositories: { 111: [remoteRepo(1001, "acme/app")] } });

    await reconcileInstallationsForUser(USER_A);

    expect(installationRow(111n)).toMatchObject({ listedAt: newerRead, deletedAt: null });
  });

  it("sends no email when the missing installation has no connected project of the owner", async () => {
    linkAccount(USER_A);
    const gone = seedInstallation({ installationId: 999n, userId: USER_A });
    seedProject({ name: "Someone else's", userId: USER_B, installationId: gone.id as string });
    stubGithub({ installations: [] });

    await reconcileInstallationsForUser(USER_A);

    expect(installationRow(999n)?.deletedAt).toEqual(expect.any(Date));
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
  });
});

describe("reconcileInstallationsForUser: no write without a full answer from GitHub", () => {
  function seedDrift() {
    linkAccount(USER_A);
    const gone = seedInstallation({ installationId: 999n, userId: USER_A });
    seedProject({ name: "Podcast CRM", userId: USER_A, installationId: gone.id as string });
  }

  it("fails as GithubUnavailableError when GET /user/installations sends 200 headers and a body that never ends", async () => {
    seedDrift();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => realTimeout(50));
    stubFetch(() => stalledBody());
    const before = fake.snapshot();

    try {
      await expect(reconcileInstallationsForUser(USER_A)).rejects.toBeInstanceOf(
        GithubUnavailableError
      );
    } finally {
      timeoutSpy.mockRestore();
    }

    // An unread list is not an empty list: no soft-delete, no disconnect, no email.
    expect(fake.snapshot()).toEqual(before);
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
  });

  it("fails as GithubUnavailableError when a repository list gets a 502, before any write", async () => {
    seedDrift();
    stubGithub({
      installations: [ACME, OCTOCAT],
      onRepositories: (installationId) =>
        installationId === 222 ? json(502, { message: "Bad Gateway" }) : undefined,
    });
    const before = fake.snapshot();

    await expect(reconcileInstallationsForUser(USER_A)).rejects.toBeInstanceOf(
      GithubUnavailableError
    );

    expect(fake.snapshot()).toEqual(before);
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
  });

  it("answers github_not_linked without a GitHub call or a write when the user has no GitHub account", async () => {
    seedInstallation({ installationId: 999n, userId: USER_A });
    const fetchMock = stubGithub({ installations: [] });
    const before = fake.snapshot();

    await expect(reconcileInstallationsForUser(USER_A)).resolves.toEqual({
      ok: false,
      reason: "github_not_linked",
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(fake.snapshot()).toEqual(before);
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
  });

  it("answers github_reauth_required without a GitHub call or a write when the token cannot be read", async () => {
    linkAccount(USER_A, "v1:not-a-readable-token");
    seedInstallation({ installationId: 999n, userId: USER_A });
    const fetchMock = stubGithub({ installations: [] });
    const before = fake.snapshot();

    await expect(reconcileInstallationsForUser(USER_A)).resolves.toEqual({
      ok: false,
      reason: "github_reauth_required",
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(fake.snapshot()).toEqual(before);
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
  });
});

describe("reconcileInstallationsForUser: GitHub refuses a read", () => {
  const SAML_FORBIDDEN = {
    message:
      "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.",
  };
  const SECONDARY_RATE_LIMIT = {
    message:
      "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
  };
  const QUOTA_LEFT = { ...JSON_HEADERS, "x-ratelimit-remaining": "4987" };

  it("claims the user's installations when one repository list answers 403; that one keeps no list", async () => {
    linkAccount(USER_A);
    seedInstallation({
      installationId: 111n,
      userId: USER_A,
      repositories: [cachedRepo("1001", "acme/app")],
    });
    stubGithub({
      installations: [ACME, OCTOCAT],
      repositories: { 222: [remoteRepo(2001, "octocat/tool")] },
      onRepositories: (installationId) =>
        installationId === 111
          ? new Response(JSON.stringify(SAML_FORBIDDEN), { status: 403, headers: QUOTA_LEFT })
          : undefined,
    });

    const result = await reconcileInstallationsForUser(USER_A);

    // The proof of the claim is the installation list, which GitHub answered.
    // The repository list is unknown: the picker reads it on open and shows
    // GitHub's refusal there.
    expect(installationRow(111n)).toMatchObject({
      userId: USER_A,
      repositories: [],
      repositoriesSyncedAt: null,
      deletedAt: null,
    });
    expect(installationRow(222n)).toMatchObject({
      userId: USER_A,
      repositories: [cachedRepo("2001", "octocat/tool")],
      repositoriesSyncedAt: expect.any(Date),
    });
    expect(result).toEqual({
      ok: true,
      installations: [installationRow(111n), installationRow(222n)],
      skippedOwnedByOther: 0,
      visibleInstallationIds: [111n, 222n],
    });
  });

  it("keeps an installation whose repository list answers 404 without its list, and claims the others", async () => {
    linkAccount(USER_A);
    seedInstallation({
      installationId: 111n,
      userId: USER_A,
      repositories: [cachedRepo("1001", "acme/app")],
    });
    const gone: RemoteInstallation = {
      id: 333,
      account: { id: 503, login: "gone-org", type: "Organization" },
    };
    stubGithub({
      installations: [ACME, gone, OCTOCAT],
      repositories: { 222: [remoteRepo(2001, "octocat/tool")] },
      onRepositories: (installationId) =>
        installationId === 111 || installationId === 333
          ? json(404, { message: "Not Found" })
          : undefined,
    });
    const rowBefore = structuredClone(installationRow(111n));

    const result = await reconcileInstallationsForUser(USER_A);

    // Removed between the two reads: the removal webhook or the next sync
    // handles the row. The user's own row stays live with no list and no sync
    // time, so the picker asks GitHub again; no new row for the other one.
    expect(installationRow(111n)).toEqual({ ...rowBefore, repositories: [], repositoriesSyncedAt: null });
    expect(installationRow(333n)).toBeUndefined();
    expect(installationRow(222n)).toMatchObject({ userId: USER_A, deletedAt: null });
    expect(result).toEqual({
      ok: true,
      installations: [installationRow(111n), installationRow(222n)],
      skippedOwnedByOther: 0,
      visibleInstallationIds: [111n, 333n, 222n],
    });
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
  });

  // A suspended installation can still be listed while its repository list is
  // refused. The refusal says nothing about the suspension: the row stays
  // suspended, so every installation_suspended check keeps refusing it.
  it.each([
    ["GitHub reports the suspension", { ...ACME, suspended_at: "2026-12-01T00:00:00Z" }],
    ["GitHub sends no suspended_at", ACME],
  ])(
    "keeps a suspended installation suspended when its repository list answers 403 (%s)",
    async (_label, remote) => {
      linkAccount(USER_A);
      const suspendedAt = new Date("2026-12-01T00:00:00Z");
      seedInstallation({ installationId: 111n, userId: USER_A, suspendedAt });
      stubGithub({
        installations: [remote],
        onRepositories: () =>
          new Response(JSON.stringify({ message: "This installation has been suspended" }), {
            status: 403,
            headers: QUOTA_LEFT,
          }),
      });

      await reconcileInstallationsForUser(USER_A);

      expect(installationRow(111n)).toMatchObject({
        userId: USER_A,
        suspendedAt,
        repositories: [],
        repositoriesSyncedAt: null,
        deletedAt: null,
      });
    }
  );

  it.each([
    ["403", 403, { message: "Forbidden" }],
    ["404", 404, { message: "Not Found" }],
  ] as const)(
    "answers github_access_lost without a write when the installation list answers %s",
    async (_label, status, body) => {
      linkAccount(USER_A);
      const gone = seedInstallation({ installationId: 999n, userId: USER_A });
      seedProject({ name: "Podcast CRM", userId: USER_A, installationId: gone.id as string });
      stubFetch(() => new Response(JSON.stringify(body), { status, headers: QUOTA_LEFT }));
      const before = fake.snapshot();

      await expect(reconcileInstallationsForUser(USER_A)).resolves.toEqual({
        ok: false,
        reason: "github_access_lost",
      });

      expect(fake.snapshot()).toEqual(before);
      expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
    }
  );

  it("fails as GithubUnavailableError on a secondary rate limit with quota left, before any write", async () => {
    linkAccount(USER_A);
    const gone = seedInstallation({ installationId: 999n, userId: USER_A });
    seedProject({ name: "Podcast CRM", userId: USER_A, installationId: gone.id as string });
    stubGithub({
      installations: [ACME],
      onRepositories: () =>
        new Response(JSON.stringify(SECONDARY_RATE_LIMIT), { status: 403, headers: QUOTA_LEFT }),
    });
    const before = fake.snapshot();

    await expect(reconcileInstallationsForUser(USER_A)).rejects.toBeInstanceOf(
      GithubUnavailableError
    );

    expect(fake.snapshot()).toEqual(before);
    expect(mockSendSourceDisconnectedEmail).not.toHaveBeenCalled();
  });
});

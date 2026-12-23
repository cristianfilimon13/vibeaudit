/**
 * The sync drift and the `installation_repositories.removed` webhook on a real
 * database: both take the installation row first, then the projects, so the two
 * transactions queue instead of deadlocking (40P01).
 *
 * The webhook side comes from a plain `pg` connection outside the app's pool and
 * runs the webhook's statements in the webhook's order: lock the installation
 * (FOR NO KEY UPDATE), prune its cached repository list, then disconnect one
 * project. No GitHub call: the user's Octokit is a stub that lists no
 * installation, so the drift removes the row, though the webhook's write moved
 * the row's `updatedAt` past the start of the reconcile's read.
 */
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { reconcileInstallationsForUser } from "@/lib/github/installation-sync";
import { sendSourceDisconnectedEmail } from "@/lib/notifications/send-source-disconnected-email";

import { dbClient } from "../setup";

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/notifications/send-source-disconnected-email", () => ({
  sendSourceDisconnectedEmail: vi.fn(),
}));

// The user's token sees no installation: every row of the user drifts.
vi.mock("@/lib/github/user-token", () => ({
  withGithubUserOctokit: vi.fn(
    async (_userId: string, read: (octokit: unknown) => Promise<unknown>) => ({
      ok: true,
      value: await read({
        paginate: async () => [],
        request: async () => ({ data: { installations: [] } }),
      }),
    })
  ),
}));

const EMAIL_DOMAIN = "@installation-drift-lock.test";

async function seed() {
  const suffix = crypto.randomUUID();
  const user = await dbClient.user.create({ data: { email: `owner-${suffix}${EMAIL_DOMAIN}` } });
  const installation = await dbClient.githubInstallation.create({
    data: {
      installationId: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)),
      accountLogin: "acme",
      accountType: "Organization",
      accountId: 501n,
      userId: user.id,
      repositories: [
        { id: "1001", nameWithOwner: "acme/app", defaultBranch: "main", private: true },
        { id: "1002", nameWithOwner: "acme/api", defaultBranch: "main", private: true },
      ],
      // Written and listed well before the reconcile reads GitHub.
      updatedAt: new Date(Date.now() - 60_000),
      listedAt: new Date(Date.now() - 60_000),
    },
  });
  const project = (name: string, githubRepoId: bigint) =>
    dbClient.project.create({
      data: {
        userId: user.id,
        name,
        slug: `p-${suffix}-${githubRepoId}`,
        repoPath: `acme/${name}`,
        repoType: "github_app",
        installationId: installation.id,
        githubRepoId,
      },
      select: { id: true, name: true },
    });
  return {
    user,
    installation,
    removedRepoProject: await project("app", 1001n),
    otherProject: await project("api", 1002n),
  };
}

// Resolves once another backend waits on a row lock of `github_installations`.
async function waitForInstallationLockWaiter(): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const rows = await dbClient.$queryRaw<Array<{ waiting: bigint }>>`
      SELECT count(*) AS waiting FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
        AND wait_event_type = 'Lock'
        AND query ILIKE '%github_installations%'`;
    if (Number(rows[0]?.waiting ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the reconcile never waited on the installation row");
}

describe.sequential("installation drift vs the removed webhook (real Postgres)", () => {
  afterEach(async () => {
    vi.mocked(sendSourceDisconnectedEmail).mockClear();
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  it("queues behind the webhook's installation lock and both transactions commit", async () => {
    const { user, installation, removedRepoProject, otherProject } = await seed();

    // The webhook: the installation row first, as `removeCachedRepositories` does.
    const webhook = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await webhook.connect();
    let reconciled: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let webhookOutcome: PromiseSettledResult<unknown> | undefined;
    try {
      await webhook.query("BEGIN");
      await webhook.query(
        `SELECT "id" FROM "github_installations" WHERE "id" = $1 FOR NO KEY UPDATE`,
        [installation.id]
      );

      // Settled from the start, so a rejection is observed while the webhook runs.
      reconciled = Promise.allSettled([reconcileInstallationsForUser(user.id)]);
      await waitForInstallationLockWaiter();

      // Then the cache prune and the project of the removed repository, as the
      // webhook does. Prisma's @updatedAt stamps the write with the client's
      // clock, after the reconcile started its read.
      [webhookOutcome] = await Promise.allSettled([
        (async () => {
          await webhook.query(
            `UPDATE "github_installations"
               SET "repositories" = $2::jsonb, "updatedAt" = $3
             WHERE "id" = $1`,
            [
              installation.id,
              JSON.stringify([
                { id: "1002", nameWithOwner: "acme/api", defaultBranch: "main", private: true },
              ]),
              new Date(),
            ]
          );
          await webhook.query(
            `UPDATE "projects" SET "disconnectedAt" = now(),
               "disconnectReason" = 'REPO_REMOVED'::"ProjectDisconnectReason"
             WHERE "id" = $1 AND "disconnectedAt" IS NULL`,
            [removedRepoProject.id]
          );
          await webhook.query("COMMIT");
        })(),
      ]);
    } finally {
      // ROLLBACK also ends a transaction that a deadlock aborted.
      if (webhookOutcome?.status !== "fulfilled") await webhook.query("ROLLBACK");
      await webhook.end();
    }

    const [reconcileOutcome] = await reconciled;

    expect(webhookOutcome).toEqual({ status: "fulfilled", value: undefined });
    expect(reconcileOutcome).toEqual({
      status: "fulfilled",
      value: { ok: true, installations: [], skippedOwnedByOther: 0, visibleInstallationIds: [] },
    });

    const row = await dbClient.githubInstallation.findUniqueOrThrow({
      where: { id: installation.id },
    });
    expect(row.deletedAt).toBeInstanceOf(Date);

    const projects = await dbClient.project.findMany({
      where: { id: { in: [removedRepoProject.id, otherProject.id] } },
      select: { id: true, disconnectReason: true },
    });
    expect(Object.fromEntries(projects.map((p) => [p.id, p.disconnectReason]))).toEqual({
      [removedRepoProject.id]: "REPO_REMOVED",
      [otherProject.id]: "INSTALLATION_REMOVED",
    });
    // The webhook disconnected its project first: the drift's email lists only its own.
    expect(sendSourceDisconnectedEmail).toHaveBeenCalledExactlyOnceWith({
      userId: user.id,
      projects: [otherProject],
    });
  });
});

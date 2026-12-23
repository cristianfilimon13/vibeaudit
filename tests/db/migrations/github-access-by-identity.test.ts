/**
 * The migration 20261206120000_github_access_by_identity.
 *
 * The test database already runs the migration, so these tests run its marked
 * blocks again on seeded rows inside a rolled-back transaction:
 * - BACKFILL empties every cached repository list, labels the projects that
 *   were disconnected before the reason column, and disconnects the live
 *   projects that run on another user's installation;
 * - GUARD stops the migration when a user has two account rows for one
 *   provider, before the unique index fails with a bare constraint error.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { uniqueViolationFields } from "@/lib/prisma-errors";

import { withTx, type TxClient } from "../helpers/tx-fixture";
import { dbClient } from "../setup";

const migrationPath = new URL(
  "../../../prisma/migrations/20261206120000_github_access_by_identity/migration.sql",
  import.meta.url,
);

const EARLIER = new Date("2026-11-01T00:00:00.000Z");
const SYNCED_AT = new Date("2026-12-01T00:00:00.000Z");
const CACHED_REPOS = [
  { id: "1001", nameWithOwner: "acme/app", defaultBranch: "main", private: true },
];

async function readBlock(name: "GUARD" | "BACKFILL"): Promise<string> {
  const migration = await readFile(migrationPath, "utf8");
  const block = migration.match(
    new RegExp(`^-- ${name}:BEGIN\\r?\\n([\\s\\S]+?)^-- ${name}:END$`, "m"),
  );
  if (!block) throw new Error(`Migration must delimit the ${name} SQL`);
  return block[1];
}

function uniqueInstallationId(): bigint {
  return BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
}

async function createUser(tx: TxClient, label: string) {
  return tx.user.create({ data: { email: `${label}-${crypto.randomUUID()}@example.com` } });
}

async function createProject(
  tx: TxClient,
  userId: string,
  name: string,
  data: {
    installationId?: string | null;
    disconnectedAt?: Date | null;
    deletedAt?: Date | null;
  } = {},
) {
  return tx.project.create({
    data: {
      userId,
      name,
      slug: `${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomUUID()}`,
      repoPath: "acme/app",
      repoType: "github_app",
      githubRepoId: 1001n,
      ...data,
    },
  });
}

describe("20261206120000_github_access_by_identity backfill", () => {
  it("empties the repo caches, disconnects other users' live projects and labels old disconnects", async () => {
    const backfill = await readBlock("BACKFILL");

    await withTx(async (tx) => {
      const userA = await createUser(tx, "owner-a");
      const userB = await createUser(tx, "user-b");
      const installationOfA = await tx.githubInstallation.create({
        data: {
          installationId: uniqueInstallationId(),
          accountLogin: "acme",
          accountType: "Organization",
          accountId: 501n,
          userId: userA.id,
          repositories: CACHED_REPOS,
          repositoriesSyncedAt: SYNCED_AT,
        },
      });
      const deletedInstallationOfA = await tx.githubInstallation.create({
        data: {
          // From the first id: a second uniqueInstallationId() in the same
          // millisecond can give back exactly the first id minus one.
          installationId: installationOfA.installationId + 1n,
          accountLogin: "acme-old",
          accountType: "Organization",
          accountId: 502n,
          userId: userA.id,
          repositories: CACHED_REPOS,
          repositoriesSyncedAt: SYNCED_AT,
          deletedAt: EARLIER,
        },
      });

      const liveOfA = await createProject(tx, userA.id, "Live of A", {
        installationId: installationOfA.id,
      });
      const liveOfB = await createProject(tx, userB.id, "Live of B", {
        installationId: installationOfA.id,
      });
      const alreadyDisconnectedOfB = await createProject(tx, userB.id, "Disconnected of B", {
        installationId: installationOfA.id,
        disconnectedAt: EARLIER,
      });
      const deletedOfB = await createProject(tx, userB.id, "Deleted of B", {
        installationId: installationOfA.id,
        deletedAt: EARLIER,
      });
      const onDeletedInstallationOfB = await createProject(tx, userB.id, "Old install of B", {
        installationId: deletedInstallationOfA.id,
      });
      const disconnectedWithoutInstallation = await createProject(tx, userA.id, "No install", {
        installationId: null,
        disconnectedAt: EARLIER,
      });

      await tx.$executeRawUnsafe(backfill);

      const installations = await tx.githubInstallation.findMany({
        where: { id: { in: [installationOfA.id, deletedInstallationOfA.id] } },
        select: { repositories: true, repositoriesSyncedAt: true },
      });
      expect(installations).toEqual([
        { repositories: [], repositoriesSyncedAt: null },
        { repositories: [], repositoriesSyncedAt: null },
      ]);

      const read = (id: string) =>
        tx.project.findUniqueOrThrow({
          where: { id },
          select: { disconnectedAt: true, disconnectReason: true, deletedAt: true },
        });

      expect(await read(liveOfB.id)).toEqual({
        disconnectedAt: expect.any(Date),
        disconnectReason: "INSTALLATION_NOT_OWNED",
        deletedAt: null,
      });
      // Step 3 overrides the step-2 label and keeps the first disconnect time.
      expect(await read(alreadyDisconnectedOfB.id)).toEqual({
        disconnectedAt: EARLIER,
        disconnectReason: "INSTALLATION_NOT_OWNED",
        deletedAt: null,
      });
      // A soft-deleted installation row still names its owner.
      expect(await read(onDeletedInstallationOfB.id)).toEqual({
        disconnectedAt: expect.any(Date),
        disconnectReason: "INSTALLATION_NOT_OWNED",
        deletedAt: null,
      });
      expect(await read(liveOfA.id)).toEqual({
        disconnectedAt: null,
        disconnectReason: null,
        deletedAt: null,
      });
      expect(await read(deletedOfB.id)).toEqual({
        disconnectedAt: null,
        disconnectReason: null,
        deletedAt: EARLIER,
      });
      expect(await read(disconnectedWithoutInstallation.id)).toEqual({
        disconnectedAt: EARLIER,
        disconnectReason: "INSTALLATION_REMOVED",
        deletedAt: null,
      });
    });
  });
});

describe("20261206120000_github_access_by_identity guard", () => {
  it("lets the migration run when every user has one account per provider", async () => {
    const guard = await readBlock("GUARD");

    await withTx(async (tx) => {
      const user = await createUser(tx, "guard-ok");
      await tx.account.create({
        data: { userId: user.id, type: "oauth", provider: "github", providerAccountId: `gh-${user.id}` },
      });
      await tx.account.create({
        data: { userId: user.id, type: "oauth", provider: "google", providerAccountId: `go-${user.id}` },
      });

      await expect(tx.$executeRawUnsafe(guard)).resolves.toBeDefined();
    });
  });

  it("stops the migration on two GitHub accounts for one user and points at SELF-HOSTING.md", async () => {
    const guard = await readBlock("GUARD");

    const error = await withTx(async (tx) => {
      const user = await createUser(tx, "guard-dup");
      // The index already exists on the test database. Drop it inside the
      // rolled-back transaction to rebuild the state before the migration.
      await tx.$executeRawUnsafe(`DROP INDEX "accounts_userId_provider_key"`);
      for (const providerAccountId of [`gh-1-${user.id}`, `gh-2-${user.id}`]) {
        await tx.account.create({
          data: { userId: user.id, type: "oauth", provider: "github", providerAccountId },
        });
      }
      // The refused statement is the last one: it aborts the transaction.
      return tx.$executeRawUnsafe(guard).then(
        () => null,
        (failure: unknown) => failure,
      );
    });

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("more than one row in \"accounts\"");
    expect((error as Error).message).toContain("SELF-HOSTING.md");

    // The rollback restored the index.
    const indexes = await dbClient.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = current_schema() AND indexname = 'accounts_userId_provider_key'`;
    expect(indexes).toHaveLength(1);
  });
});

describe("accounts unique (userId, provider)", () => {
  it("finds the row by userId_provider and refuses a second GitHub account with P2002", async () => {
    await withTx(async (tx) => {
      const user = await createUser(tx, "one-github");
      const first = await tx.account.create({
        data: { userId: user.id, type: "oauth", provider: "github", providerAccountId: `gh-a-${user.id}` },
      });

      const found = await tx.account.findUnique({
        where: { userId_provider: { userId: user.id, provider: "github" } },
      });
      expect(found?.id).toBe(first.id);

      // The refused write is the last statement: it aborts the transaction.
      const error: unknown = await tx.account
        .create({
          data: { userId: user.id, type: "oauth", provider: "github", providerAccountId: `gh-b-${user.id}` },
        })
        .catch((failure: unknown) => failure);

      expect(error).toMatchObject({ code: "P2002" });
      expect(uniqueViolationFields(error)).toEqual(["userId", "provider"]);
    });
  });
});

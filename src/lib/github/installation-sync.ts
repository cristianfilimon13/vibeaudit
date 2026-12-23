import type { Octokit } from "@octokit/rest";
import {
  ProjectDisconnectReason,
  type GithubInstallation,
  type Prisma,
} from "@/generated/prisma";

import { classifyGithubFailure } from "@/lib/github/fetch-deadline";
import { disconnectOwnerProjects } from "@/lib/github/project-disconnect";
import {
  asGithubUnavailable,
  fetchUserInstallationRepositories,
  type CachedInstallationRepository,
} from "@/lib/github/repo-cache";
import {
  withGithubUserOctokit,
  type GithubUserTokenFailure,
} from "@/lib/github/user-token";
import { log } from "@/lib/logger";
import { sendSourceDisconnectedEmail } from "@/lib/notifications/send-source-disconnected-email";
import { prisma } from "@/lib/prisma";

// An installation has one owner, fixed when its row is created. A user claims an
// installation only with proof: its id is in `GET /user/installations`, read with
// that user's own token. A row of another user stays with its owner, even when
// it is soft-deleted, and no update writes `userId`.

type OctokitLike = Pick<Octokit, "request"> & {
  paginate?: (
    route: string,
    parameters?: Record<string, unknown>
  ) => Promise<unknown[]>;
};

interface RemoteInstallation {
  installationId: bigint;
  accountLogin: string;
  accountType: string;
  accountId: bigint;
  /**
   * GitHub's `suspended_at`: a date for a suspended installation, null for an
   * active one. Undefined when GitHub sent no valid value: the row then keeps
   * its own suspension.
   */
  suspendedAt: Date | null | undefined;
}

/**
 * The user's read of one installation's repositories. GitHub may refuse it while
 * it lists the installation: `refused` (403: a SAML session, an org policy) or
 * `gone` (404: removed between the two reads).
 */
type RepositoryRead =
  | { read: "listed"; repositories: CachedInstallationRepository[] }
  | { read: "refused" }
  | { read: "gone" };

/** What the user's token showed, read in full before the first write. */
interface RemoteView {
  installations: RemoteInstallation[];
  /** The user's view of the repositories, only for the installations the user may own. */
  repositories: Map<string, RepositoryRead>;
}

/**
 * `github_access_lost`: GitHub refused the user's installation list (403 or 404),
 * so the reconcile has no proof to claim or remove a row with.
 */
export type ReconcileFailure = GithubUserTokenFailure | "github_access_lost";

/**
 * `visibleInstallationIds`: every installation id the user's token listed, the
 * ones another user owns included. It tells an installation the user sees but
 * cannot claim from one the user's GitHub account cannot see at all.
 */
export type ReconcileInstallationsResult =
  | {
      ok: true;
      installations: GithubInstallation[];
      skippedOwnedByOther: number;
      visibleInstallationIds: bigint[];
    }
  | { ok: false; reason: ReconcileFailure };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function suspendedAtOf(value: unknown): Date | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function mapRemoteInstallation(value: unknown): RemoteInstallation | null {
  const installation = asRecord(value);
  const account = asRecord(installation?.account);
  if (!installation || !account) return null;

  const installationId = installation.id;
  const accountId = account.id;
  const accountLogin = account.login;
  const accountType = account.type;

  if (
    (typeof installationId !== "number" && typeof installationId !== "string") ||
    (typeof accountId !== "number" && typeof accountId !== "string") ||
    typeof accountLogin !== "string" ||
    typeof accountType !== "string"
  ) {
    return null;
  }

  return {
    installationId: BigInt(installationId),
    accountId: BigInt(accountId),
    accountLogin,
    accountType,
    suspendedAt: suspendedAtOf(installation.suspended_at),
  };
}

async function fetchUserInstallations(
  octokit: OctokitLike
): Promise<RemoteInstallation[]> {
  try {
    if (typeof octokit.paginate === "function") {
      const installations = await octokit.paginate("GET /user/installations", {
        per_page: 100,
      });
      return installations
        .map(mapRemoteInstallation)
        .filter((installation) => installation !== null);
    }

    const response = await octokit.request("GET /user/installations", {
      per_page: 100,
    });
    const data = asRecord(response.data);
    const installations = Array.isArray(data?.installations)
      ? data.installations
      : [];
    return installations
      .map(mapRemoteInstallation)
      .filter((installation) => installation !== null);
  } catch (error) {
    throw asGithubUnavailable(error);
  }
}

/** The owner of each installation that has a row, soft-deleted rows included. */
async function ownersOf(installationIds: bigint[]): Promise<Map<string, string>> {
  if (installationIds.length === 0) return new Map();
  const rows = await prisma.githubInstallation.findMany({
    where: { installationId: { in: installationIds } },
    select: { installationId: true, userId: true },
  });
  return new Map(rows.map((row) => [row.installationId.toString(), row.userId]));
}

type GithubRefusal = "forbidden" | "not_found";

/**
 * Runs one GitHub read. An access answer (403 that is not a rate limit, or 404)
 * comes back as a value; every other failure is thrown as is, so a 401 still
 * reaches the token refresh and an unavailable GitHub still stops the sync.
 */
async function readOrRefusal<T>(
  read: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; refusal: GithubRefusal }> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    const kind = classifyGithubFailure(error);
    if (kind !== "forbidden" && kind !== "not_found") throw error;
    return { ok: false, refusal: kind };
  }
}

/**
 * All the GitHub reads of a sync. The repositories are read only for an
 * installation without a row or with a row of this user: the list of an
 * installation that another user owns is not this user's to store. Returns null
 * when GitHub refuses the installation list itself.
 */
async function readRemoteView(octokit: Octokit, userId: string): Promise<RemoteView | null> {
  const listed = await readOrRefusal(() => fetchUserInstallations(octokit));
  if (!listed.ok) {
    log.warn("github_installation_list_refused", { userId, refusal: listed.refusal });
    return null;
  }
  const installations = listed.value;
  const owners = await ownersOf(installations.map((installation) => installation.installationId));

  const repositories = new Map<string, RepositoryRead>();
  for (const installation of installations) {
    const key = installation.installationId.toString();
    const owner = owners.get(key);
    if (owner !== undefined && owner !== userId) continue;
    const read = await readOrRefusal(() =>
      fetchUserInstallationRepositories(octokit, installation.installationId)
    );
    if (read.ok) {
      repositories.set(key, { read: "listed", repositories: read.value });
      continue;
    }
    log.warn("github_installation_repositories_refused", {
      userId,
      installationId: key,
      refusal: read.refusal,
    });
    repositories.set(key, { read: read.refusal === "forbidden" ? "refused" : "gone" });
  }
  return { installations, repositories };
}

/**
 * Writes the installation for the user: a new row, or the user's own row, which
 * comes back if it was soft-deleted. Returns false when the row belongs to
 * another user, which happens when that user's request created it after the read.
 * A refused repository list keeps no list and no sync time: the picker reads it
 * again on open and shows GitHub's answer there. The suspension changes only on
 * GitHub's `suspended_at`: a read, listed or refused, is no proof of it, so
 * without that field the row keeps its own.
 *
 * `listedAt` takes `readStartedAt`, the start of the read that listed the
 * installation, and only moves forward: a sync that read earlier and commits
 * later keeps the newer read's value, which the drift check compares with.
 */
async function claimInstallation(
  tx: Prisma.TransactionClient,
  userId: string,
  installation: RemoteInstallation,
  read: Exclude<RepositoryRead, { read: "gone" }>,
  readStartedAt: Date,
  now: Date
): Promise<boolean> {
  const account = {
    accountLogin: installation.accountLogin,
    accountType: installation.accountType,
    accountId: installation.accountId,
  };
  const listed = read.read === "listed";
  const list = (listed ? read.repositories : []) as unknown as Prisma.InputJsonValue;
  const syncedAt = listed ? now : null;
  const suspension =
    installation.suspendedAt === undefined ? {} : { suspendedAt: installation.suspendedAt };

  // ON CONFLICT DO NOTHING: a row created since the read keeps its creator.
  const created = await tx.githubInstallation.createMany({
    data: [
      {
        installationId: installation.installationId,
        ...account,
        userId,
        repositories: list,
        repositoriesSyncedAt: syncedAt,
        ...suspension,
        listedAt: readStartedAt,
      },
    ],
    skipDuplicates: true,
  });
  if (created.count === 1) return true;

  const owned = { installationId: installation.installationId, userId };
  const updated = await tx.githubInstallation.updateMany({
    where: owned,
    data: {
      ...account,
      repositories: list,
      repositoriesSyncedAt: syncedAt,
      ...suspension,
      deletedAt: null,
    },
  });
  if (updated.count !== 1) return false;
  // The row is locked by the update above, so this filter reads its last value.
  await tx.githubInstallation.updateMany({
    where: { ...owned, OR: [{ listedAt: null }, { listedAt: { lt: readStartedAt } }] },
    data: { listedAt: readStartedAt },
  });
  return true;
}

/**
 * The user's live rows that GitHub no longer lists for the user: soft-deleted,
 * and only the user's own projects on them are disconnected.
 *
 * Only a row that no read since `readStartedAt` listed drifts: a row whose
 * `listedAt` is at or after it was claimed by a newer reconcile of the same user,
 * whose read is newer than this one. `listedAt` and not `updatedAt`: a webhook
 * that writes the row (a pruned repository list, a suspension) moves
 * `updatedAt`, but it is no proof that GitHub still lists the installation for
 * the user. Each row is soft-deleted before its projects, the order of the
 * removal webhook (installation row, then projects), so the two queue instead
 * of deadlocking. The update re-checks its filter once it holds the row, so a
 * row that a newer reconcile claimed while this transaction waited keeps its
 * projects.
 */
async function removeDriftedInstallations(
  tx: Prisma.TransactionClient,
  userId: string,
  remote: RemoteInstallation[],
  readStartedAt: Date,
  now: Date
): Promise<Array<{ id: string; name: string }>> {
  const driftedWhere = {
    userId,
    deletedAt: null,
    OR: [{ listedAt: null }, { listedAt: { lt: readStartedAt } }],
    installationId: { notIn: remote.map((installation) => installation.installationId) },
  } satisfies Prisma.GithubInstallationWhereInput;
  const drifted = await tx.githubInstallation.findMany({
    where: driftedWhere,
    select: { id: true },
    orderBy: { id: "asc" },
    take: 100,
  });

  const disconnectedProjects: Array<{ id: string; name: string }> = [];
  for (const installation of drifted) {
    const removed = await tx.githubInstallation.updateMany({
      where: { ...driftedWhere, id: installation.id },
      data: { deletedAt: now },
    });
    if (removed.count === 0) continue;
    disconnectedProjects.push(
      ...(await disconnectOwnerProjects(tx, {
        installationDbId: installation.id,
        ownerUserId: userId,
        reason: ProjectDisconnectReason.INSTALLATION_REMOVED,
        now,
      }))
    );
  }
  return disconnectedProjects;
}

/**
 * Brings the user's installation rows in line with what the user's GitHub token
 * sees. Every GitHub read runs before the first write, so a GitHub that cannot
 * answer (`GithubUnavailableError`, thrown as is) changes nothing: no row, no
 * soft-delete, no disconnect, no email. A token that cannot be used, or an
 * installation list that GitHub refuses (`github_access_lost`), is a result
 * without a write.
 */
export async function reconcileInstallationsForUser(
  userId: string
): Promise<ReconcileInstallationsResult> {
  const readStartedAt = new Date();
  const read = await withGithubUserOctokit(userId, (octokit) =>
    readRemoteView(octokit, userId)
  );
  if (!read.ok) return { ok: false, reason: read.reason };
  if (read.value === null) return { ok: false, reason: "github_access_lost" };
  const remote = read.value;
  const now = new Date();

  const reconciled = await prisma.$transaction(async (tx) => {
    let skippedOwnedByOther = 0;
    for (const installation of remote.installations) {
      const repositories = remote.repositories.get(installation.installationId.toString());
      // Removed between the two reads: the removal webhook or the next sync
      // handles the row. The user's own row keeps no list and no sync time,
      // so the picker reads GitHub again instead of serving the refused list.
      if (repositories?.read === "gone") {
        await tx.githubInstallation.updateMany({
          where: { installationId: installation.installationId, userId, deletedAt: null },
          data: { repositories: [], repositoriesSyncedAt: null },
        });
        continue;
      }
      const claimed =
        repositories !== undefined &&
        (await claimInstallation(tx, userId, installation, repositories, readStartedAt, now));
      if (!claimed) skippedOwnedByOther += 1;
    }

    const disconnectedProjects = await removeDriftedInstallations(
      tx,
      userId,
      remote.installations,
      readStartedAt,
      now
    );

    const installations = await tx.githubInstallation.findMany({
      where: { userId, deletedAt: null },
      orderBy: { createdAt: "asc" },
      take: 100,
    });
    return { installations, skippedOwnedByOther, disconnectedProjects };
  });

  if (reconciled.skippedOwnedByOther > 0) {
    log.info("github_installations_owned_by_other_skipped", {
      userId,
      skippedOwnedByOther: reconciled.skippedOwnedByOther,
    });
  }
  if (reconciled.disconnectedProjects.length > 0) {
    await sendSourceDisconnectedEmail({
      userId,
      projects: reconciled.disconnectedProjects,
    });
  }

  return {
    ok: true,
    installations: reconciled.installations,
    skippedOwnedByOther: reconciled.skippedOwnedByOther,
    visibleInstallationIds: remote.installations.map((installation) => installation.installationId),
  };
}

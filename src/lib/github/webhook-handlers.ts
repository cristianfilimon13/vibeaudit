import type { Prisma } from "@/generated/prisma";
import { invalidateInstallationToken } from "@/lib/github/app-client";
import { disconnectOwnerProjects } from "@/lib/github/project-disconnect";
import { log } from "@/lib/logger";
import { sendSourceDisconnectedEmail } from "@/lib/notifications/send-source-disconnected-email";
import { prisma } from "@/lib/prisma";
import { getRedisConnection } from "@/lib/queue/client";

// Cross-event debounce for the disconnect email. Per-event
// coalescing (one mail per webhook listing all affected projects) already exists;
// this guards against a burst of installation_repositories.removed events for the
// same installation firing N mails. A short SET NX lock lets the first event in a
// burst send and the rest skip — while project disconnect writes still run for all.
const DISCONNECT_MAIL_DEBOUNCE_TTL_SECONDS = 60;

function disconnectMailLockKey(installationDbId: string): string {
  return `gh:disconnect-mail:${installationDbId}`;
}

/**
 * Best-effort cross-event lock around the disconnect email. Returns `true` when
 * this caller should send (it won the lock or Redis is unavailable → fail-open),
 * `false` when a recent event in the same burst already sent it.
 */
async function shouldSendDisconnectMail(installationDbId: string): Promise<boolean> {
  try {
    const acquired = await getRedisConnection().set(
      disconnectMailLockKey(installationDbId),
      "1",
      "EX",
      DISCONNECT_MAIL_DEBOUNCE_TTL_SECONDS,
      "NX"
    );
    return acquired === "OK";
  } catch (error) {
    log.warn("[GithubWebhook] disconnect-mail debounce unavailable; sending", {
      installationDbId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

type WebhookPayload = Record<string, unknown>;

interface InstallationInfo {
  installationId: bigint;
  accountLogin: string;
  accountType: string;
  accountId: bigint;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  return null;
}

function parseInstallation(payload: WebhookPayload): InstallationInfo | null {
  const installation = asRecord(payload.installation);
  const account = asRecord(installation?.account);
  if (!installation || !account) return null;

  const installationId = toBigInt(installation.id);
  const accountId = toBigInt(account.id);
  const accountLogin = account.login;
  const accountType = account.type;

  if (
    installationId === null ||
    accountId === null ||
    typeof accountLogin !== "string" ||
    typeof accountType !== "string"
  ) {
    return null;
  }

  return {
    installationId,
    accountLogin,
    accountType,
    accountId,
  };
}

interface InstallationOwnerRow {
  id: string;
  userId: string;
  accountLogin: string;
}

/**
 * Tells the installation's owner which of their projects a webhook just
 * disconnected. Disconnect writes run for every event; the email is debounced
 * cross-event so a bulk removal burst yields one notice, not one per event.
 */
async function sendDisconnectEmail(
  row: InstallationOwnerRow,
  projects: Array<{ id: string; name: string }>
) {
  if (projects.length === 0) return;

  if (!(await shouldSendDisconnectMail(row.id))) {
    log.info("[GithubWebhook] disconnect email debounced (burst)", {
      installationDbId: row.id,
      projectCount: projects.length,
    });
    return;
  }

  await sendSourceDisconnectedEmail({
    userId: row.userId,
    accountLogin: row.accountLogin,
    projects,
  });
}

function cachedRepositoryId(value: unknown): string | null {
  const id = asRecord(value)?.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : null;
}

/**
 * Drops the removed repos from the installation's cached repository list. The
 * row lock serializes a burst of removal events, so no event writes back a
 * list that still holds a repo another event removed.
 */
async function removeCachedRepositories(
  tx: Prisma.TransactionClient,
  installationDbId: string,
  repoIds: bigint[]
) {
  await tx.$queryRaw`
    SELECT "id"
    FROM "github_installations"
    WHERE "id" = ${installationDbId}
    FOR NO KEY UPDATE
  `;
  const current = await tx.githubInstallation.findUnique({
    where: { id: installationDbId },
    select: { repositories: true },
  });
  const cached = Array.isArray(current?.repositories) ? current.repositories : [];
  const removed = new Set(repoIds.map((repoId) => repoId.toString()));
  const kept = cached.filter((repo) => {
    const id = cachedRepositoryId(repo);
    return id === null || !removed.has(id);
  });
  if (kept.length === cached.length) return;

  await tx.githubInstallation.update({
    where: { id: installationDbId },
    data: { repositories: kept },
  });
}

export async function handleInstallation(payload: WebhookPayload) {
  const action = typeof payload.action === "string" ? payload.action : "";
  const installation = parseInstallation(payload);
  if (!installation) {
    log.warn("[GithubWebhook] Invalid installation payload", { action });
    return;
  }

  if (action === "created") {
    // The webhook carries no proof that a user of this instance can see the
    // installation. Only the setup callback and the sync, with the user's own
    // GitHub token, create and claim the row.
    log.info("[GithubWebhook] Installation created; the callback or the sync claims it", {
      installationId: installation.installationId.toString(),
      accountLogin: installation.accountLogin,
    });
    return;
  }

  const row = await prisma.githubInstallation.findUnique({
    where: { installationId: installation.installationId },
    select: {
      id: true,
      userId: true,
      accountLogin: true,
    },
  });

  if (!row) {
    log.warn("[GithubWebhook] Unknown installation event", {
      action,
      installationId: installation.installationId.toString(),
    });
    return;
  }

  if (action === "deleted") {
    const disconnected = await disconnectOwnerProjects(prisma, {
      installationDbId: row.id,
      ownerUserId: row.userId,
      reason: "INSTALLATION_REMOVED",
    });
    await sendDisconnectEmail(row, disconnected);
    await prisma.githubInstallation.update({
      where: { id: row.id },
      data: { deletedAt: new Date(), suspendedAt: null },
    });
    // Purge the cached installation token so an in-flight clone/graph job can't
    // mint a still-valid token for the now-revoked installation.
    await invalidateInstallationToken(installation.installationId);
    return;
  }

  if (action === "suspend" || action === "suspended") {
    await prisma.githubInstallation.update({
      where: { id: row.id },
      data: { suspendedAt: new Date() },
    });
    await invalidateInstallationToken(installation.installationId);
    return;
  }

  if (action === "unsuspend") {
    await prisma.githubInstallation.update({
      where: { id: row.id },
      data: { suspendedAt: null },
    });
    return;
  }

  log.warn("[GithubWebhook] Unsupported installation action", { action });
}

export async function handleInstallationRepositories(payload: WebhookPayload) {
  const action = typeof payload.action === "string" ? payload.action : "";
  const installation = parseInstallation(payload);
  if (!installation) {
    log.warn("[GithubWebhook] Invalid installation_repositories payload", {
      action,
    });
    return;
  }

  const row = await prisma.githubInstallation.findUnique({
    where: { installationId: installation.installationId },
    select: {
      id: true,
      userId: true,
      accountLogin: true,
      deletedAt: true,
    },
  });

  if (!row || row.deletedAt) {
    log.warn("[GithubWebhook] Repository event for unknown installation", {
      action,
      installationId: installation.installationId.toString(),
    });
    return;
  }

  if (action === "removed") {
    const removed = Array.isArray(payload.repositories_removed)
      ? payload.repositories_removed
      : [];
    const repoIds = removed
      .map((repo) => toBigInt(asRecord(repo)?.id))
      .filter((repoId) => repoId !== null);

    const disconnected = await prisma.$transaction(async (tx) => {
      await removeCachedRepositories(tx, row.id, repoIds);
      return disconnectOwnerProjects(tx, {
        installationDbId: row.id,
        ownerUserId: row.userId,
        reason: "REPO_REMOVED",
        repoIds,
      });
    });
    await sendDisconnectEmail(row, disconnected);
    return;
  }

  if (action === "added") {
    // The cached list is the owner's view, and only the owner's token can fill
    // it. Mark it stale: the next read of the repositories fills it again.
    await prisma.githubInstallation.update({
      where: { id: row.id },
      data: { repositoriesSyncedAt: null },
    });
    return;
  }

  log.warn("[GithubWebhook] Unsupported repository action", { action });
}

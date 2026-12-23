import {
  ProjectDisconnectReason,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma";

/**
 * `Project.disconnectedAt` and `Project.disconnectReason` are one pair. Every
 * write that disconnects a project goes through `disconnectOwnerProjects`, and
 * every write that reconnects one spreads this value.
 */
export const CLEARED_DISCONNECT = { disconnectedAt: null, disconnectReason: null } as const;

/**
 * The reason a reader shows for a project. A process from before the reason
 * column writes `disconnectedAt` without a reason; that disconnect came from a
 * removed installation, so a null reason reads as `INSTALLATION_REMOVED`.
 */
export function effectiveDisconnectReason(project: {
  disconnectedAt: Date | null;
  disconnectReason: ProjectDisconnectReason | null;
}): ProjectDisconnectReason | null {
  if (project.disconnectedAt === null) return null;
  return project.disconnectReason ?? ProjectDisconnectReason.INSTALLATION_REMOVED;
}

/**
 * Disconnects the live, connected projects of the installation's owner and
 * returns them (`repoIds` narrows the set to those repos). Projects of other
 * users on the same installation are never touched. A project that is already
 * disconnected keeps its first reason and time.
 *
 * One statement (UPDATE … RETURNING) writes and returns the rows, so the call
 * returns exactly the rows it wrote. The `deleted` webhook takes no installation
 * lock: when it and the sync drift disconnect the same project, only the one
 * whose write set the pair returns it, and the project is in one email.
 */
export async function disconnectOwnerProjects(
  db: Prisma.TransactionClient | PrismaClient,
  input: {
    installationDbId: string;
    ownerUserId: string;
    reason: ProjectDisconnectReason;
    repoIds?: bigint[];
    now?: Date;
  }
): Promise<Array<{ id: string; name: string }>> {
  // No `take` cap: the email lists exactly the projects the update writes.
  return db.project.updateManyAndReturn({
    where: {
      installationId: input.installationDbId,
      userId: input.ownerUserId,
      deletedAt: null,
      disconnectedAt: null,
      ...(input.repoIds ? { githubRepoId: { in: input.repoIds } } : {}),
    },
    data: {
      disconnectedAt: input.now ?? new Date(),
      disconnectReason: input.reason,
    },
    select: { id: true, name: true },
  });
}

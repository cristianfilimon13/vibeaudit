/**
 * The disconnect pair on a real database: `disconnectOwnerProjects` writes
 * `disconnectedAt` and `disconnectReason` together, only on the installation
 * owner's live, connected projects, and returns exactly the rows it wrote.
 */
import { describe, expect, it } from "vitest";

import {
  CLEARED_DISCONNECT,
  disconnectOwnerProjects,
  effectiveDisconnectReason,
} from "@/lib/github/project-disconnect";

import { withTx, type TxClient } from "../helpers/tx-fixture";

const EARLIER = new Date("2026-11-01T00:00:00.000Z");
const NOW = new Date("2026-12-06T12:00:00.000Z");

async function seed(tx: TxClient) {
  const suffix = crypto.randomUUID();
  const owner = await tx.user.create({ data: { email: `owner-${suffix}@example.com` } });
  const other = await tx.user.create({ data: { email: `other-${suffix}@example.com` } });
  const installation = await tx.githubInstallation.create({
    data: {
      installationId: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)),
      accountLogin: "acme",
      accountType: "Organization",
      accountId: 501n,
      userId: owner.id,
      repositories: [],
    },
  });
  const secondInstallation = await tx.githubInstallation.create({
    data: {
      installationId: installation.installationId + 1n,
      accountLogin: "acme-two",
      accountType: "Organization",
      accountId: 502n,
      userId: owner.id,
      repositories: [],
    },
  });

  let index = 0;
  const project = (
    userId: string,
    name: string,
    data: {
      installationId?: string;
      githubRepoId?: bigint;
      deletedAt?: Date;
      disconnectedAt?: Date;
      disconnectReason?: "REPO_REMOVED";
    } = {},
  ) =>
    tx.project.create({
      data: {
        userId,
        name,
        slug: `p-${suffix}-${index++}`,
        repoPath: "acme/app",
        repoType: "github_app",
        installationId: installation.id,
        githubRepoId: 1001n,
        ...data,
      },
      select: { id: true, name: true },
    });

  return {
    owner,
    installation,
    ownerApp: await project(owner.id, "Owner app", { githubRepoId: 1001n }),
    ownerApi: await project(owner.id, "Owner api", { githubRepoId: 1002n }),
    otherApp: await project(other.id, "Other app"),
    ownerDeleted: await project(owner.id, "Owner deleted", { deletedAt: EARLIER }),
    ownerAlready: await project(owner.id, "Owner already", {
      disconnectedAt: EARLIER,
      disconnectReason: "REPO_REMOVED",
    }),
    ownerOtherInstallation: await project(owner.id, "Owner second install", {
      installationId: secondInstallation.id,
    }),
  };
}

async function disconnectState(tx: TxClient, ids: string[]) {
  const rows = await tx.project.findMany({
    where: { id: { in: ids } },
    select: { id: true, disconnectedAt: true, disconnectReason: true },
  });
  return Object.fromEntries(
    rows.map((row) => [row.id, { disconnectedAt: row.disconnectedAt, disconnectReason: row.disconnectReason }]),
  );
}

const byId = (left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id);

/**
 * The client the code under test gets: `writer` runs once, right after the
 * first `project` statement of the call resolves. It stands for another path
 * (the `deleted` webhook, the sync drift) that takes no installation lock and
 * commits between two statements of the call.
 */
function withWriterAfterFirstStatement(tx: TxClient, writer: () => Promise<unknown>): TxClient {
  let fired = false;
  const project = new Proxy(tx.project, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const result = await value.apply(target, args);
        if (!fired) {
          fired = true;
          await writer();
        }
        return result;
      };
    },
  });
  return new Proxy(tx, {
    get(target, key) {
      return key === "project" ? project : Reflect.get(target, key);
    },
  });
}

describe("disconnectOwnerProjects", () => {
  it("writes the pair only on the owner's live, connected projects and returns exactly those", async () => {
    await withTx(async (tx) => {
      const s = await seed(tx);

      const result = await disconnectOwnerProjects(tx, {
        installationDbId: s.installation.id,
        ownerUserId: s.owner.id,
        reason: "INSTALLATION_REMOVED",
        now: NOW,
      });

      expect([...result].sort(byId)).toEqual([s.ownerApp, s.ownerApi].sort(byId));

      const state = await disconnectState(
        tx,
        [s.ownerApp, s.ownerApi, s.otherApp, s.ownerDeleted, s.ownerAlready, s.ownerOtherInstallation].map(
          (row) => row.id,
        ),
      );
      const written = Object.entries(state)
        .filter(([, row]) => row.disconnectedAt?.getTime() === NOW.getTime())
        .map(([id]) => id)
        .sort();
      expect(written).toEqual(result.map((row) => row.id).sort());

      expect(state[s.ownerApp.id]).toEqual({ disconnectedAt: NOW, disconnectReason: "INSTALLATION_REMOVED" });
      expect(state[s.ownerApi.id]).toEqual({ disconnectedAt: NOW, disconnectReason: "INSTALLATION_REMOVED" });
      expect(state[s.otherApp.id]).toEqual({ disconnectedAt: null, disconnectReason: null });
      expect(state[s.ownerDeleted.id]).toEqual({ disconnectedAt: null, disconnectReason: null });
      expect(state[s.ownerOtherInstallation.id]).toEqual({ disconnectedAt: null, disconnectReason: null });
      expect(state[s.ownerAlready.id]).toEqual({ disconnectedAt: EARLIER, disconnectReason: "REPO_REMOVED" });
    });
  });

  it("narrows the set to repoIds", async () => {
    await withTx(async (tx) => {
      const s = await seed(tx);

      const result = await disconnectOwnerProjects(tx, {
        installationDbId: s.installation.id,
        ownerUserId: s.owner.id,
        reason: "REPO_REMOVED",
        repoIds: [1001n],
        now: NOW,
      });

      expect(result).toEqual([s.ownerApp]);
      const state = await disconnectState(tx, [s.ownerApp.id, s.ownerApi.id, s.otherApp.id]);
      expect(state[s.ownerApp.id]).toEqual({ disconnectedAt: NOW, disconnectReason: "REPO_REMOVED" });
      expect(state[s.ownerApi.id]).toEqual({ disconnectedAt: null, disconnectReason: null });
      expect(state[s.otherApp.id]).toEqual({ disconnectedAt: null, disconnectReason: null });
    });
  });

  it("does not rewrite a project that is already disconnected", async () => {
    await withTx(async (tx) => {
      const s = await seed(tx);
      const input = {
        installationDbId: s.installation.id,
        ownerUserId: s.owner.id,
        reason: "REPO_REMOVED" as const,
        repoIds: [1001n],
        now: NOW,
      };

      await disconnectOwnerProjects(tx, input);
      const second = await disconnectOwnerProjects(tx, {
        ...input,
        reason: "INSTALLATION_REMOVED",
        repoIds: undefined,
        now: new Date("2026-12-07T00:00:00.000Z"),
      });

      // Only the project the first call left connected is written now.
      expect(second).toEqual([s.ownerApi]);
      const state = await disconnectState(tx, [s.ownerApp.id, s.ownerAlready.id]);
      expect(state[s.ownerApp.id]).toEqual({ disconnectedAt: NOW, disconnectReason: "REPO_REMOVED" });
      expect(state[s.ownerAlready.id]).toEqual({ disconnectedAt: EARLIER, disconnectReason: "REPO_REMOVED" });
    });
  });

  it("returns only the rows it wrote when another path disconnects a project during the call", async () => {
    await withTx(async (tx) => {
      const s = await seed(tx);
      // The same guarded write the other path sends.
      const racing = withWriterAfterFirstStatement(tx, () =>
        tx.project.updateMany({
          where: { id: s.ownerApi.id, disconnectedAt: null },
          data: { disconnectedAt: EARLIER, disconnectReason: "INSTALLATION_REMOVED" },
        }),
      );

      const result = await disconnectOwnerProjects(racing, {
        installationDbId: s.installation.id,
        ownerUserId: s.owner.id,
        reason: "INSTALLATION_REMOVED",
        now: NOW,
      });

      // Each project is in exactly one email: the call returns a project only
      // when its own write set the pair.
      const state = await disconnectState(tx, [s.ownerApp.id, s.ownerApi.id]);
      const writtenByCall = Object.entries(state)
        .filter(([, row]) => row.disconnectedAt?.getTime() === NOW.getTime())
        .map(([id]) => id)
        .sort();
      expect(result.map((row) => row.id).sort()).toEqual(writtenByCall);
      expect(writtenByCall).toContain(s.ownerApp.id);
    });
  });

  it("returns an empty list when no project matches", async () => {
    await withTx(async (tx) => {
      const s = await seed(tx);

      const result = await disconnectOwnerProjects(tx, {
        installationDbId: s.installation.id,
        ownerUserId: s.owner.id,
        reason: "REPO_REMOVED",
        repoIds: [],
      });

      expect(result).toEqual([]);
      const state = await disconnectState(tx, [s.ownerApp.id, s.ownerApi.id]);
      expect(state[s.ownerApp.id].disconnectedAt).toBeNull();
      expect(state[s.ownerApi.id].disconnectedAt).toBeNull();
    });
  });

  it("CLEARED_DISCONNECT clears both fields of the pair", async () => {
    await withTx(async (tx) => {
      const s = await seed(tx);

      await tx.project.update({ where: { id: s.ownerAlready.id }, data: { ...CLEARED_DISCONNECT } });

      const state = await disconnectState(tx, [s.ownerAlready.id]);
      expect(state[s.ownerAlready.id]).toEqual({ disconnectedAt: null, disconnectReason: null });
    });
  });
});

describe("effectiveDisconnectReason", () => {
  it("is null for a connected project, even with a stale reason", () => {
    expect(effectiveDisconnectReason({ disconnectedAt: null, disconnectReason: null })).toBeNull();
    expect(effectiveDisconnectReason({ disconnectedAt: null, disconnectReason: "REPO_REMOVED" })).toBeNull();
  });

  it("reads a disconnect without a reason as INSTALLATION_REMOVED", () => {
    expect(effectiveDisconnectReason({ disconnectedAt: EARLIER, disconnectReason: null })).toBe(
      "INSTALLATION_REMOVED",
    );
  });

  it("returns the stored reason", () => {
    expect(
      effectiveDisconnectReason({ disconnectedAt: EARLIER, disconnectReason: "INSTALLATION_NOT_OWNED" }),
    ).toBe("INSTALLATION_NOT_OWNED");
    expect(effectiveDisconnectReason({ disconnectedAt: EARLIER, disconnectReason: "REPO_REMOVED" })).toBe(
      "REPO_REMOVED",
    );
  });
});

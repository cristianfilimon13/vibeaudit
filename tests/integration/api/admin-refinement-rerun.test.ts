import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";


const readActivity = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: readActivity }));
const acquireLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/project-lock", () => ({ acquireProjectLock: acquireLock }));
const releaseProject = vi.fn();
const projectSignal = new AbortController().signal;
beforeEach(() => {
  acquireLock.mockResolvedValue({ held: true, release: releaseProject, signal: projectSignal });
});

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockRefineAuditRun = vi.hoisted(() => vi.fn());
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockEnsureFsWorkingCopy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async () => {
  return {
    forbidden: () => Response.json({ error: "Super-admin required" }, { status: 403 }),
    unauthorized: () => Response.json({ error: "Unauthorized" }, { status: 401 }),
    notFound: (resource: string) =>
      Response.json({ error: `${resource} not found` }, { status: 404 }),
    badRequest: (error: string, errors?: unknown) =>
      Response.json({ error, errors }, { status: 400 }),
    conflict: (error: string, extra?: Record<string, unknown>) =>
      Response.json({ error, ...(extra ?? {}) }, { status: 409 }),
    success: (data: unknown, status = 200) => Response.json(data, { status }),
    serverError: () => Response.json({ error: "Internal server error" }, { status: 500 }),
    getAuthSession: mockGetAuthSession,
  };
});

vi.mock("@/lib/audit/refinement", () => ({
  refineAuditRun: (...args: unknown[]) => mockRefineAuditRun(...args),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
    auditRefinementRun: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
    },
  },
}));

// A forced re-run reads a filesystem project's working copy outside
// any run. The real FsWorkingCopyError class is kept.
vi.mock("@/lib/repo/fs-working-copy", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/repo/fs-working-copy")>();
  return {
    ...original,
    ensureFsWorkingCopy: (...args: unknown[]) => mockEnsureFsWorkingCopy(...args),
  };
});

import { POST } from "@/app/api/admin/audit-runs/[id]/refinement/rerun/route";
import { FsWorkingCopyError } from "@/lib/repo/fs-working-copy";

const FS_RUN = {
  id: "run-1",
  status: "COMPLETED",
  branch: "feature",
  project: { id: "p1", repoType: "filesystem", repoPath: "/srv/source", branch: "main" },
};
const GITHUB_RUN = {
  id: "run-1",
  status: "COMPLETED",
  branch: "main",
  project: { id: "p1", repoType: "github_app", repoPath: "https://github.com/o/r" },
};

function rerun() {
  return POST(
    new NextRequest("http://localhost/api/admin/audit-runs/run-1/refinement/rerun", {
      method: "POST",
    }),
    { params: Promise.resolve({ id: "run-1" }) }
  );
}

describe("POST /api/admin/audit-runs/[id]/refinement/rerun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: true } });
    mockRefineAuditRun.mockResolvedValue({ status: "COMPLETED" });
    mockFindUnique.mockResolvedValue({ auditRunId: "run-1", status: "COMPLETED" });
    mockEnsureFsWorkingCopy.mockResolvedValue("/clones/fs/p1");
  });

  it.each(["run", "audit-one"])("never switches the working copy under a reserved %s", async (kind) => {
    mockAuditRunFindFirst.mockResolvedValue(FS_RUN);
    readActivity.mockResolvedValueOnce({ kind, auditRunId: "other-branch-run" });
    const res = await rerun();
    expect(acquireLock).toHaveBeenCalledBefore(readActivity);
    expect(readActivity).toHaveBeenCalledWith("p1");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "audit_in_progress" });
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockRefineAuditRun).not.toHaveBeenCalled();
    expect(releaseProject).toHaveBeenCalledOnce();
  });

  it.each([FS_RUN, GITHUB_RUN])("refuses a busy $project.repoType checkout", async (run) => {
    mockAuditRunFindFirst.mockResolvedValue(run);
    acquireLock.mockResolvedValueOnce({ held: false, release: releaseProject });
    const res = await rerun();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "audit_in_progress" });
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockRefineAuditRun).not.toHaveBeenCalled();
  });

  it("returns 403 for non-admin users", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: false } });

    const res = await rerun();

    expect(res.status).toBe(403);
  });

  it("returns the updated refinement row for super-admins", async () => {
    // The existence check precedes the rerun.
    mockAuditRunFindFirst.mockResolvedValue(GITHUB_RUN);

    const res = await rerun();
    const body = await res.json();

    expect(mockRefineAuditRun).toHaveBeenCalledWith("run-1", { force: true, signal: projectSignal });
    expect(res.status).toBe(200);
    expect(body).toEqual({ auditRunId: "run-1", status: "COMPLETED" });
  });

  // Only a COMPLETED run takes a forced re-run. Any other status answers 409
  // before the first LLM call: an active run still owns its refinement, and a
  // FAILED or CANCELED run has nothing to re-run.
  it.each(["RUNNING", "REFINING", "CANCELED", "FAILED"])(
    "answers 409 run_not_completed for a %s run, with no LLM call",
    async (status) => {
      mockAuditRunFindFirst.mockResolvedValue({ ...FS_RUN, status });

      const res = await rerun();
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body).toEqual({
        error: "Refinement can only be rerun on a completed run",
        code: "run_not_completed",
      });
      expect(mockRefineAuditRun).not.toHaveBeenCalled();
      expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
    }
  );

  it("a GitHub project makes no working copy", async () => {
    mockAuditRunFindFirst.mockResolvedValue(GITHUB_RUN);

    await rerun();

    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
  });

  describe("filesystem project", () => {
    beforeEach(() => {
      mockAuditRunFindFirst.mockResolvedValue(FS_RUN);
    });

    it("ensures the run's working copy before the re-run reads it", async () => {
      mockRefineAuditRun.mockImplementation(async () => {
        expect(releaseProject).not.toHaveBeenCalled();
        // Evidence reads the copy: it exists by now.
        expect(mockEnsureFsWorkingCopy).toHaveBeenCalledWith({
          projectId: "p1",
          sourcePath: "/srv/source",
          branch: "feature",
        }, { signal: expect.any(AbortSignal) });
        return { status: "COMPLETED" };
      });

      const res = await rerun();

      expect(releaseProject).toHaveBeenCalledOnce();
      expect(res.status).toBe(200);
      expect(mockRefineAuditRun).toHaveBeenCalledOnce();
    });

    // A project soft-delete leaves its runs in place. A re-run must not copy
    // the source back for a deleted project: the retention sweep only sees
    // live projects, so that copy would stay on disk.
    it("answers 404 for a run of a deleted project and makes no copy", async () => {
      const deletedProjectRun = {
        ...FS_RUN,
        project: { ...FS_RUN.project, deletedAt: new Date("2026-11-20T00:00:00Z") },
      };
      // Prisma's own filter: a relation filter `project: { deletedAt: null }`
      // drops the run of a deleted project.
      mockAuditRunFindFirst.mockImplementation(
        async ({ where }: { where: { project?: { deletedAt?: null } } }) =>
          where.project?.deletedAt === null && deletedProjectRun.project.deletedAt !== null
            ? null
            : deletedProjectRun
      );

      const res = await rerun();

      expect(res.status).toBe(404);
      expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
      expect(mockRefineAuditRun).not.toHaveBeenCalled();
    });

    it("a run with no branch of its own uses the project's branch", async () => {
      mockAuditRunFindFirst.mockResolvedValue({ ...FS_RUN, branch: null });

      await rerun();

      expect(mockEnsureFsWorkingCopy).toHaveBeenCalledWith(
        expect.objectContaining({ branch: "main" }), { signal: projectSignal }
      );
    });

    it("answers 400 when the copy cannot be built and does not re-run", async () => {
      mockEnsureFsWorkingCopy.mockRejectedValue(
        new FsWorkingCopyError("source_unreadable", "cannot read the source directory /srv/source")
      );

      const res = await rerun();
      const body = await res.json();

      expect(releaseProject).toHaveBeenCalledOnce();
      expect(res.status).toBe(400);
      expect(body.error).not.toContain("/srv/source");
      expect(mockRefineAuditRun).not.toHaveBeenCalled();
    });

    it("answers 500 when the re-run fails", async () => {
      mockRefineAuditRun.mockRejectedValue(new Error("reviewer exploded"));

      const res = await rerun();

      expect(releaseProject).toHaveBeenCalledOnce();
      expect(res.status).toBe(500);
    });
  });
});

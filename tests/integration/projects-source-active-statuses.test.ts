import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import {
  ACTIVE_AUDIT_STATUSES,
  TERMINAL_AUDIT_STATUSES,
} from "@/lib/audit/run-statuses";

// The Change Source route must block during EVERY active audit
// phase, not just a four-status subset that omits PREPARING_* and RECONCILING.

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      update: (...args: unknown[]) => mockProjectUpdate(...args),
    },
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
  },
}));

const mockAssertFilesystemRepoAllowed = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/tools/path-guard", () => ({
  assertFilesystemRepoAllowed: (...args: unknown[]) =>
    mockAssertFilesystemRepoAllowed(...args),
  FilesystemDisabledError: class FilesystemDisabledError extends Error {},
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: mockQueueAdd }),
}));

vi.mock("@/lib/queue/signing", () => ({
  enqueueProjectJob: vi.fn().mockResolvedValue({}),
}));

import { PATCH } from "@/app/api/projects/[id]/source/route";

const session = { user: { id: "user-1" } };

function makePatchReq(body: unknown) {
  return new NextRequest("http://localhost/api/projects/project-1/source", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const patchContext = { params: Promise.resolve({ id: "project-1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockProjectFindFirst.mockResolvedValue({
    id: "project-1",
    userId: "user-1",
    repoType: "filesystem",
    repoPath: "/safe/repos/project",
    installationId: null,
    githubRepoId: null,
    lastIndexedSha: "sha-1",
    deletedAt: null,
  });
  mockAssertFilesystemRepoAllowed.mockResolvedValue("/safe/repos/project");
  mockProjectUpdate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "project-1",
    ...data,
  }));
});

/**
 * Faithfully simulate Prisma's `status: { in: [...] }` filter: return an active
 * run row only when the scenario's status is actually in the set the route
 * passed. This makes the test assert exactly which statuses the route blocks on.
 */
function simulateActiveAudit(runStatus: string) {
  mockAuditRunFindFirst.mockImplementation(
    async (args: { where?: { status?: { in?: string[] } } }) => {
      const set = args?.where?.status?.in ?? [];
      return set.includes(runStatus)
        ? { id: "run-1", status: runStatus }
        : null;
    }
  );
}

describe("Change Source route — active-status guard", () => {
  it.each(ACTIVE_AUDIT_STATUSES)(
    "returns 409 audit_in_progress when a %s run exists",
    async (status) => {
      simulateActiveAudit(status);

      const response = await PATCH(
        makePatchReq({ repoType: "filesystem", repoPath: "/raw/path" }),
        patchContext
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "audit_in_progress" });
      expect(mockProjectUpdate).not.toHaveBeenCalled();
    }
  );

  it.each(TERMINAL_AUDIT_STATUSES)(
    "allows a source swap when the only run is %s (terminal)",
    async (status) => {
      simulateActiveAudit(status);

      const response = await PATCH(
        makePatchReq({ repoType: "filesystem", repoPath: "/raw/path" }),
        patchContext
      );

      expect(response.status).toBe(200);
    }
  );
});

vi.mock("@/lib/api/rate-limit-user", () => ({ enforceUserRateLimit: async () => null }));

vi.mock("@/lib/audit/audit-one-lock", () => ({ readAuditOneLockStrict: async () => ({ status: "idle" }) }));

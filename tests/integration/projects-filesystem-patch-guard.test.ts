import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The generic project PATCH must not let an authenticated owner
// repoint a filesystem project to an arbitrary server path. Source transitions
// (including repoPath) are owned exclusively by the Change Source route.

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
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      update: (...args: unknown[]) => mockProjectUpdate(...args),
    },
    apiUsage: {
      aggregate: (...args: unknown[]) => mockApiUsageAggregate(...args),
    },
  },
}));

vi.mock("@/lib/slug/retry", () => ({
  withSlugRetry: (fn: () => unknown) => fn(),
}));

const mockGenerateProjectSlug = vi.hoisted(() => vi.fn());
vi.mock("@/lib/slug/project-slug", () => ({
  generateProjectSlug: (...args: unknown[]) => mockGenerateProjectSlug(...args),
}));

const mockHasAnthropicApiKey = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/anthropic-key", () => ({
  hasAnthropicApiKey: (...args: unknown[]) => mockHasAnthropicApiKey(...args),
}));

import { PATCH } from "@/app/api/projects/[id]/route";

const session = { user: { id: "user-1" } };

function makePatchReq(body: unknown) {
  return new NextRequest("http://localhost/api/projects/project-1", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const patchContext = { params: Promise.resolve({ id: "project-1" }) };

const existingFsProject = {
  id: "project-1",
  userId: "user-1",
  name: "FS project",
  repoType: "filesystem",
  repoPath: "/safe/repos/project",
  deletedAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockProjectFindFirst.mockResolvedValue(existingFsProject);
  mockProjectUpdate.mockImplementation(async ({ data }: { data: object }) => ({
    ...existingFsProject,
    ...data,
  }));
  mockHasAnthropicApiKey.mockResolvedValue(true);
});

describe("generic project PATCH — filesystem repoPath guard", () => {
  it("rejects a repoPath change to a different server path and does not mutate", async () => {
    const response = await PATCH(
      makePatchReq({ repoPath: "/etc/secrets" }),
      patchContext
    );

    expect(response.status).toBe(400);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  // The generic PATCH takes no source key at all, not even the stored value:
  // the settings form sends only name, branch and description.
  it("refuses repoPath even at the current value", async () => {
    const response = await PATCH(
      makePatchReq({ repoPath: "/safe/repos/project" }),
      patchContext
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Validation failed");
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("refuses repoType even at the current value", async () => {
    const response = await PATCH(
      makePatchReq({ repoType: "filesystem" }),
      patchContext
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Validation failed");
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("allows ordinary field updates when repoPath is omitted", async () => {
    const response = await PATCH(
      makePatchReq({ name: "Renamed project", description: "new desc" }),
      patchContext
    );

    expect(response.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: "Renamed project" }),
      })
    );
  });

  it("still rejects fs→remote repoType transition (existing guard untouched)", async () => {
    const response = await PATCH(
      makePatchReq({ repoType: "github_pat" }),
      patchContext
    );

    expect(response.status).toBe(400);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("returns 401 and does not mutate when unauthenticated (AUTH-001)", async () => {
    mockGetAuthSession.mockResolvedValueOnce(null);

    const response = await PATCH(
      makePatchReq({ repoPath: "/etc/secrets" }),
      patchContext
    );

    expect(response.status).toBe(401);
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("returns 404 for a project owned by another user (TENANT-001)", async () => {
    // The userId-scoped findFirst returns null for someone else's project, so
    // the guard must never run against a row the caller cannot see.
    mockProjectFindFirst.mockResolvedValueOnce(null);

    const response = await PATCH(
      makePatchReq({ repoPath: "/etc/secrets" }),
      patchContext
    );

    expect(response.status).toBe(404);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });
});

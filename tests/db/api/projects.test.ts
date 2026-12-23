import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UserRole } from "@/generated/prisma";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const dbState = vi.hoisted(() => ({
  client: null as unknown,
}));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) {
          throw new Error("Real-DB test client is not set");
        }
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
    DEFAULT_PROJECT_CAP_USD: null,
    GITHUB_APP_SLUG: null,
    RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: 10,
  }),
}));

vi.mock("@/lib/audit/backend", () => ({
  getAuditBackendStatus: vi.fn().mockResolvedValue({
    engine: "claude_cli",
    backend: "claude_cli",
    source: "test",
  }),
  resolveAuditBackend: vi.fn().mockResolvedValue({
    engine: "claude_cli",
    backend: "claude_cli",
    source: "test",
  }),
}));

vi.mock("@/lib/audit/anthropic-key", () => ({
  hasAnthropicApiKey: vi.fn().mockResolvedValue(false),
  checkByokKeyPreflight: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(null),
}));

import { GET as listProjects } from "@/app/api/projects/route";
import {
  DELETE as deleteProject,
  GET as getProject,
} from "@/app/api/projects/[id]/route";
import { GET as listProjectRuns } from "@/app/api/projects/[id]/runs/route";

function sessionFor(userId: string, role: UserRole = "USER") {
  return {
    user: {
      id: userId,
      role,
      isSuperAdmin: role === "ADMIN",
    },
  };
}

function request(path: string) {
  return new NextRequest(`http://localhost${path}`);
}

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

async function seedProject(tx: TxClient, ownerEmail: string, deletedAt: Date | null = null) {
  const user = await tx.user.create({
    data: { email: ownerEmail },
  });
  const project = await tx.project.create({
    data: {
      userId: user.id,
      name: `Project ${crypto.randomUUID()}`,
      slug: `project-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-api",
      deletedAt,
    },
  });
  return { user, project };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.client = null;
  mockGetAuthSession.mockResolvedValue(null);
});

describe("real-DB API route auth and ownership", () => {
  it("returns 401 for GET /api/projects without a session", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      mockGetAuthSession.mockResolvedValueOnce(null);

      const response = await listProjects(request("/api/projects"));

      expect(response.status).toBe(401);
    });
  });

  it("returns 401 for GET /api/projects/[id]/runs without a session", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      mockGetAuthSession.mockResolvedValueOnce(null);

      const response = await listProjectRuns(request("/api/projects/p1/runs"), ctx("p1"));

      expect(response.status).toBe(401);
    });
  });

  it("returns 404 when a user requests a project owned by someone else", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { project } = await seedProject(tx, "owner@example.com");
      const other = await tx.user.create({
        data: { email: "other@example.com" },
      });
      mockGetAuthSession.mockResolvedValueOnce(sessionFor(other.id));

      const response = await getProject(request(`/api/projects/${project.id}`), ctx(project.id));

      expect(response.status).toBe(404);
    });
  });

  it("returns 404 when a user deletes a project owned by someone else", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { project } = await seedProject(tx, "delete-owner@example.com");
      const other = await tx.user.create({
        data: { email: "delete-other@example.com" },
      });
      mockGetAuthSession.mockResolvedValueOnce(sessionFor(other.id));

      const response = await deleteProject(request(`/api/projects/${project.id}`), ctx(project.id));

      expect(response.status).toBe(404);
      await expect(
        tx.project.findUnique({
          where: { id: project.id },
          select: { deletedAt: true },
        }),
      ).resolves.toEqual({ deletedAt: null });
    });
  });

  it("returns 404 for a soft-deleted project owned by the session user", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const { user, project } = await seedProject(
        tx,
        "soft-delete-owner@example.com",
        new Date("2026-06-01T00:00:00.000Z"),
      );
      mockGetAuthSession.mockResolvedValueOnce(sessionFor(user.id));

      const response = await getProject(request(`/api/projects/${project.id}`), ctx(project.id));

      expect(response.status).toBe(404);
    });
  });
});

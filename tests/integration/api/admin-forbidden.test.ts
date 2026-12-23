import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditPrompt: {
      findMany: vi.fn(),
      count: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock("@/lib/audit/backend", () => ({
  getAuditBackendStatus: vi.fn(),
}));

import { GET as getWorkerHealth } from "@/app/api/admin/worker-health/route";
import {
  GET as getPrompts,
  POST as createPrompt,
} from "@/app/api/admin/prompts/route";
import { PATCH as updatePrompt } from "@/app/api/admin/prompts/[id]/route";

const makeJsonRequest = (path: string, method: string) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });

const routeCases = [
  {
    name: "GET /api/admin/worker-health",
    invoke: () => getWorkerHealth(),
  },
  {
    name: "GET /api/admin/prompts",
    invoke: () =>
      getPrompts(new NextRequest("http://localhost/api/admin/prompts")),
  },
  {
    name: "POST /api/admin/prompts",
    invoke: () => createPrompt(makeJsonRequest("/api/admin/prompts", "POST")),
  },
  {
    name: "PATCH /api/admin/prompts/[id]",
    invoke: () =>
      updatePrompt(
        makeJsonRequest("/api/admin/prompts/prompt-1", "PATCH"),
        { params: Promise.resolve({ id: "prompt-1" }) }
      ),
  },
];

describe("admin route authorization boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(routeCases)(
    "returns 401 for unauthenticated requests to $name",
    async ({ invoke }) => {
      mockGetAuthSession.mockResolvedValue(null);

      const res = await invoke();

      expect(res.status).toBe(401);
    }
  );

  it.each(routeCases)(
    "returns 403 for authenticated non-admin requests to $name",
    async ({ invoke }) => {
      mockGetAuthSession.mockResolvedValue({
        user: { id: "user-1", role: "USER", isSuperAdmin: false },
      });

      const res = await invoke();

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({
        error: "Admin access required",
      });
    }
  );
});

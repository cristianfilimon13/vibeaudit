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

const mockPromptFindFirst = vi.hoisted(() => vi.fn());
const mockPromptFindUnique = vi.hoisted(() => vi.fn());
const mockPromptCreate = vi.hoisted(() => vi.fn());
const mockPromptUpdate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditPrompt: {
      findFirst: (...a: unknown[]) => mockPromptFindFirst(...a),
      findUnique: (...a: unknown[]) => mockPromptFindUnique(...a),
      create: (...a: unknown[]) => mockPromptCreate(...a),
      update: (...a: unknown[]) => mockPromptUpdate(...a),
    },
  },
}));

import { POST } from "@/app/api/admin/prompts/route";
import { PATCH } from "@/app/api/admin/prompts/[id]/route";

const makeRequest = (path: string, method: string, body: object) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const routeCases = [
  {
    name: "POST /api/admin/prompts",
    invoke: (content: string) =>
      POST(
        makeRequest("/api/admin/prompts", "POST", {
          domain: "SECURITY",
          name: "Security",
          content,
        })
      ),
    mockWrite: mockPromptCreate,
    okStatus: 201,
  },
  {
    name: "PATCH /api/admin/prompts/[id]",
    invoke: (content: string) =>
      PATCH(makeRequest("/api/admin/prompts/prompt-1", "PATCH", { content }), {
        params: Promise.resolve({ id: "prompt-1" }),
      }),
    mockWrite: mockPromptUpdate,
    okStatus: 200,
  },
];

describe("admin prompt content length", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "admin-1", role: "ADMIN" } });
    mockPromptFindFirst.mockResolvedValue({ version: 1 });
    mockPromptFindUnique.mockResolvedValue({ id: "prompt-1", domain: "SECURITY" });
    mockPromptCreate.mockResolvedValue({ id: "prompt-2" });
    mockPromptUpdate.mockResolvedValue({ id: "prompt-1" });
  });

  it.each(routeCases)(
    "$name refuses a content over 20 000 characters and saves nothing",
    async ({ invoke, mockWrite }) => {
      const res = await invoke("a".repeat(20_001));

      expect(res.status).toBe(400);
      expect(mockWrite).not.toHaveBeenCalled();
    }
  );

  it.each(routeCases)(
    "$name accepts a content of exactly 20 000 characters",
    async ({ invoke, mockWrite, okStatus }) => {
      const content = "a".repeat(20_000);

      const res = await invoke(content);

      expect(res.status).toBe(okStatus);
      expect(mockWrite.mock.calls[0][0].data.content).toBe(content);
    }
  );
});

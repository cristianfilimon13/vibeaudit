import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockGetAuditBackendStatus = vi.hoisted(() => vi.fn());
const mockSetPersistedAuditBackend = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", () => {
  return {
    getAuthSession: mockGetAuthSession,
    parseBody: async (request: NextRequest) => ({ data: await request.json() }),
    success: (data: unknown, status = 200) => Response.json(data, { status }),
    unauthorized: () => Response.json({ error: "Unauthorized" }, { status: 401 }),
    forbidden: (message = "Forbidden") =>
      Response.json({ error: message }, { status: 403 }),
    badRequest: (message: string) =>
      Response.json({ error: message }, { status: 400 }),
    serverError: (error: unknown) =>
      Response.json({ error: String(error) }, { status: 500 }),
  };
});

vi.mock("@/lib/audit/backend", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/backend")>();
  return {
    ...original,
    getAuditBackendStatus: (...args: unknown[]) =>
      mockGetAuditBackendStatus(...args),
    setPersistedAuditBackend: (...args: unknown[]) =>
      mockSetPersistedAuditBackend(...args),
  };
});

import { GET, POST } from "@/app/api/admin/audit-backend/route";

const makeReq = (body: unknown) =>
  new NextRequest("http://localhost/api/admin/audit-backend", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("/api/admin/audit-backend", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    mockGetAuditBackendStatus.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "database",
      available: true,
      error: null,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([null, [], {}, { engine: 42 }, { backend: null }])("rejects invalid request body %j", async (body) => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", isSuperAdmin: true },
    });

    const res = await POST(makeReq(body));

    expect(res.status).toBe(400);
    expect(mockSetPersistedAuditBackend).not.toHaveBeenCalled();
  });

  it("keeps accepting the legacy backend field", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", isSuperAdmin: true },
    });

    const res = await POST(makeReq({ backend: "claude_cli" }));

    expect(res.status).toBe(200);
    expect(mockSetPersistedAuditBackend).toHaveBeenCalledWith("claude_cli");
  });

  it("requires super-admin for reads", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", isSuperAdmin: false },
    });

    const res = await GET();

    expect(res.status).toBe(403);
  });

  it("allows super-admins to set claude_sdk", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", isSuperAdmin: true },
    });

    const res = await POST(makeReq({ engine: "claude_sdk" }));

    expect(res.status).toBe(200);
    expect(mockSetPersistedAuditBackend).toHaveBeenCalledWith("claude_sdk");
  });

  it("rejects claude_sdk when ANTHROPIC_API_KEY is missing", async () => {
    mockGetAuthSession.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", isSuperAdmin: true },
    });
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);

    const res = await POST(makeReq({ engine: "claude_sdk" }));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("ANTHROPIC_API_KEY is missing");
    expect(mockSetPersistedAuditBackend).not.toHaveBeenCalled();
  });
});

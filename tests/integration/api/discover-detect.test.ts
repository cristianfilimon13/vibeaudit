import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockUserFindUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...args: unknown[]) => mockUserFindUnique(...args) },
  },
}));

const mockDecryptToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crypto/token-encryption", () => ({
  decryptToken: (...args: unknown[]) => mockDecryptToken(...args),
}));

const mockDetectRepository = vi.hoisted(() => vi.fn());
vi.mock("@/lib/redesign/repo-detect", () => ({
  detectRepository: (...args: unknown[]) => mockDetectRepository(...args),
}));

import { POST } from "@/app/api/projects/discover/detect/route";

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc" });
  mockDecryptToken.mockReturnValue("ghp_token");
  mockDetectRepository.mockResolvedValue({
    name: "app",
    branches: ["main"],
    loc: 100,
    files: 3,
    languages: [{ name: "TypeScript", percent: 100 }],
    estimateMinutes: 1,
  });
});

function req(body: object) {
  return new NextRequest("http://localhost/api/projects/discover/detect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/projects/discover/detect", () => {
  it("rejects invalid body", async () => {
    const res = await POST(req({ source: "bad", target: "" }));
    expect(res.status).toBe(400);
  });

  it("requires token for GitHub detection", async () => {
    mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: null });
    const res = await POST(req({ source: "github", target: "acme/app" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "NO_GITHUB_TOKEN" });
  });

  it("detects a URL target with the user's GitHub token", async () => {
    const res = await POST(req({ source: "url", target: "https://github.com/acme/app" }));
    expect(res.status).toBe(200);
    expect(mockUserFindUnique).toHaveBeenCalledWith({
      where: { id: "user-1" },
      select: { githubTokenEncrypted: true },
    });
    expect(mockDetectRepository).toHaveBeenCalledWith(
      { source: "url", target: "https://github.com/acme/app" },
      "ghp_token"
    );
  });

  it("rejects the filesystem source before any disk read", async () => {
    const res = await POST(req({ source: "fs", target: "/repo" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Validation failed" });
    expect(mockUserFindUnique).not.toHaveBeenCalled();
    expect(mockDetectRepository).not.toHaveBeenCalled();
  });
});

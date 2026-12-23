import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The other tests drive two API routes only with a
// session: POST /api/projects/discover/detect (fs refused before any
// disk read) and GET /api/integrations/github/installations (the App-off
// list). Without a session, both answer 401 before they read the database, the
// disk or GitHub.

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({
  auth: (...args: unknown[]) => mockAuth(...args),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn() },
}));

const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockInstallationFindMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...args: unknown[]) => mockUserFindUnique(...args) },
    githubInstallation: {
      findMany: (...args: unknown[]) => mockInstallationFindMany(...args),
    },
  },
}));

const mockDetectRepository = vi.hoisted(() => vi.fn());
vi.mock("@/lib/redesign/repo-detect", () => ({
  detectRepository: (...args: unknown[]) => mockDetectRepository(...args),
}));

const mockReconcileInstallationsForUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/installation-sync", () => ({
  reconcileInstallationsForUser: (...args: unknown[]) =>
    mockReconcileInstallationsForUser(...args),
}));

import { POST as detect } from "@/app/api/projects/discover/detect/route";
import { GET as listInstallations } from "@/app/api/integrations/github/installations/route";

function detectRequest(body: object) {
  return new NextRequest("http://localhost/api/projects/discover/detect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue(null);
});

describe("discover and installations API routes without a session", () => {
  it.each([
    ["a GitHub repo", { source: "github", target: "acme/app" }],
    ["a URL", { source: "url", target: "https://github.com/acme/app" }],
    // The fs source is a 400 with a session; without one, auth answers first.
    ["the refused fs source", { source: "fs", target: "/srv/repos/app" }],
  ])("detect answers 401 for %s and reads nothing", async (_label, body) => {
    const res = await detect(detectRequest(body));

    expect(res.status).toBe(401);
    expect(mockUserFindUnique).not.toHaveBeenCalled();
    expect(mockDetectRepository).not.toHaveBeenCalled();
  });

  it("detect answers 401 for a session without a user id", async () => {
    mockAuth.mockResolvedValue({ user: {} });

    const res = await detect(detectRequest({ source: "url", target: "https://github.com/acme/app" }));

    expect(res.status).toBe(401);
    expect(mockDetectRepository).not.toHaveBeenCalled();
  });

  it("the installations list answers 401 and calls neither the database nor GitHub", async () => {
    const res = await listInstallations();

    expect(res.status).toBe(401);
    expect(mockInstallationFindMany).not.toHaveBeenCalled();
    expect(mockReconcileInstallationsForUser).not.toHaveBeenCalled();
  });
});

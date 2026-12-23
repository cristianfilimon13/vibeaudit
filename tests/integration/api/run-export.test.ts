import { unzipSync, strFromU8 } from "fflate";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
  },
}));

import { GET } from "@/app/api/runs/[id]/export/route";

const makeContext = (id = "run-1") => ({ params: Promise.resolve({ id }) });

function makeRequest(path = "/api/runs/run-1/export") {
  return new NextRequest(`http://localhost${path}`);
}

function makeRun() {
  return {
    previousRunId: "previous-run",
    completedAt: new Date("2026-05-27T10:00:00.000Z"),
    phasePlan: [["SECURITY"], ["TESTING"]] as string[][],
    project: { name: "VibeAudit" },
    refinementRun: { status: "COMPLETED" },
    results: [
      {
        id: "result-security",
        createdAt: new Date("2026-05-27T09:00:00.000Z"),
        findingsCompleteAt: new Date("2026-05-27T09:00:00.000Z"),
        markdownRaw: "report",
        grade: "E",
        gradeRefined: "C",
        summary: "New security observations.",
        auditPrompt: { domain: "SECURITY", name: "Security" },
        findings: [
          {
            id: "new-1",
            findingRef: "S-01",
            severity: "CRITICAL",
            status: "OPEN",
            title: "New critical finding",
            description: "New description",
            filePath: "src/auth.ts",
            lineNumber: 12,
            codeSnippet: "const token = 'sk-***REDACTED***';",
            suggestion: "Move it to managed secrets.",
            lineageStatus: "NEW",
            visibleInReport: true,
          },
          {
            id: "carried-1",
            findingRef: "S-02",
            severity: "HIGH",
            status: "OPEN",
            title: "Carried high finding",
            description: "Carried description",
            filePath: "src/session.ts",
            lineNumber: 20,
            codeSnippet: "session.secure = false;",
            suggestion: "Set secure cookies.",
            lineageStatus: "CARRIED_OVER",
            visibleInReport: true,
          },
          {
            id: "hidden-1",
            findingRef: "S-03",
            severity: "LOW",
            status: "OPEN",
            title: "Hidden finding",
            description: "Hidden description",
            filePath: "src/hidden.ts",
            lineNumber: 1,
            codeSnippet: "hidden();",
            suggestion: "Hidden",
            lineageStatus: "NEW",
            visibleInReport: false,
          },
        ],
      },
      {
        id: "result-testing",
        createdAt: new Date("2026-05-27T09:30:00.000Z"),
        findingsCompleteAt: new Date("2026-05-27T09:30:00.000Z"),
        markdownRaw: "report",
        grade: "B",
        gradeRefined: "B",
        summary: "Testing summary.",
        auditPrompt: { domain: "TESTING", name: "Testing" },
        findings: [
          {
            id: "test-1",
            findingRef: "T-01",
            severity: "MEDIUM",
            status: "OPEN",
            title: "Visible testing finding",
            description: "Test description",
            filePath: "tests/app.test.ts",
            lineNumber: 4,
            codeSnippet: "expect(true).toBe(true);",
            suggestion: "Add behavioral assertions.",
            lineageStatus: "NEW",
            visibleInReport: true,
          },
        ],
      },
    ],
  };
}

describe("GET /api/runs/[id]/export", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
    mockAuditRunFindFirst.mockResolvedValue(makeRun());
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const res = await GET(makeRequest(), makeContext());

    expect(res.status).toBe(401);
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });

  it("returns 404 when the scoped run is missing", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const res = await GET(makeRequest(), makeContext());

    expect(res.status).toBe(404);
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "run-1",
          status: "COMPLETED",
          project: { userId: "user-1", deletedAt: null },
          deletedAt: null,
        },
      }),
    );
  });

  it("rejects an unknown domain", async () => {
    const res = await GET(makeRequest("/api/runs/run-1/export?domain=NOPE"), makeContext());

    expect(res.status).toBe(400);
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });

  it("returns a single markdown domain export from the visible reconciled set", async () => {
    const res = await GET(
      makeRequest("/api/runs/run-1/export?domain=SECURITY"),
      makeContext(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="vibeaudit_sec_2026-05-27.md"',
    );

    const markdown = await res.text();
    expect(markdown).toContain("## New observations");
    expect(markdown).toContain("New critical finding");
    expect(markdown).toContain("Carried high finding");
    expect(markdown).toContain("[CARRIED OVER]");
    expect(markdown).not.toContain("Hidden finding");
    expect(markdown).toContain("sk-***REDACTED***");
  });

  it("returns a zip with one markdown file per domain result", async () => {
    const res = await GET(makeRequest(), makeContext());

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="vibeaudit_audit_2026-05-27.zip"',
    );

    const zip = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(zip).sort()).toEqual([
      "vibeaudit_sec_2026-05-27.md",
      "vibeaudit_test_2026-05-27.md",
    ]);
    expect(strFromU8(zip["vibeaudit_sec_2026-05-27.md"])).toContain(
      "Carried high finding",
    );
  });

  // The report holds the user's findings: no browser or proxy cache may keep it.
  it.each([
    ["the markdown export", "/api/runs/run-1/export?domain=SECURITY"],
    ["the zip export", "/api/runs/run-1/export"],
  ])("marks %s private and no-store", async (_label, path) => {
    const res = await GET(makeRequest(path), makeContext());

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  describe("a run whose plan expects a domain with no result", () => {
    beforeEach(() => {
      mockAuditRunFindFirst.mockResolvedValue({
        ...makeRun(),
        phasePlan: [["SECURITY"], ["TESTING", "DEVOPS"]],
      });
    });

    it("reads the plan of the run", async () => {
      await GET(makeRequest(), makeContext());

      expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ phasePlan: true }) }),
      );
    });

    it("returns 200 for that domain, with the reason", async () => {
      const res = await GET(makeRequest("/api/runs/run-1/export?domain=DEVOPS"), makeContext());

      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toBe(
        'attachment; filename="vibeaudit_ops_2026-05-27.md"',
      );
      expect(await res.text()).toContain(
        "Status: Not audited\nReason: No result was recorded for this domain.\n",
      );
    });

    it("returns 404 for a domain that is neither in the plan nor in the results", async () => {
      const res = await GET(makeRequest("/api/runs/run-1/export?domain=LOGGING"), makeContext());

      expect(res.status).toBe(404);
    });

    it("a severity filter with no match still zips that domain", async () => {
      const res = await GET(
        makeRequest("/api/runs/run-1/export?severity=LOW,INFO"),
        makeContext(),
      );

      expect(res.status).toBe(200);
      const zip = unzipSync(new Uint8Array(await res.arrayBuffer()));
      expect(Object.keys(zip)).toEqual(["vibeaudit_ops_2026-05-27.md"]);
    });
  });

  describe("severity filter", () => {
    it("zips only the domains and findings at the selected severities", async () => {
      const res = await GET(
        makeRequest("/api/runs/run-1/export?severity=CRITICAL"),
        makeContext(),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toBe(
        'attachment; filename="vibeaudit_audit_2026-05-27_critical.zip"',
      );
      const zip = unzipSync(new Uint8Array(await res.arrayBuffer()));
      expect(Object.keys(zip)).toEqual(["vibeaudit_sec_2026-05-27.md"]);
      const markdown = strFromU8(zip["vibeaudit_sec_2026-05-27.md"]);
      expect(markdown).toContain("New critical finding");
      expect(markdown).not.toContain("Carried high finding");
      expect(markdown).toContain("> Filtered export: lists only CRITICAL findings.");
    });

    it("all five severities give the unfiltered zip", async () => {
      const res = await GET(
        makeRequest("/api/runs/run-1/export?severity=CRITICAL,HIGH,MEDIUM,LOW,INFO"),
        makeContext(),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toBe(
        'attachment; filename="vibeaudit_audit_2026-05-27.zip"',
      );
      const zip = unzipSync(new Uint8Array(await res.arrayBuffer()));
      expect(Object.keys(zip).sort()).toEqual([
        "vibeaudit_sec_2026-05-27.md",
        "vibeaudit_test_2026-05-27.md",
      ]);
    });

    it("returns 404 when no visible finding has the selected severities", async () => {
      // The only LOW finding is hidden by refinement.
      const res = await GET(
        makeRequest("/api/runs/run-1/export?severity=LOW,INFO"),
        makeContext(),
      );

      expect(res.status).toBe(404);
    });

    it.each(["NOPE", "", "HIGH,"])("rejects the severity list %j", async (severity) => {
      const res = await GET(
        makeRequest(`/api/runs/run-1/export?severity=${severity}`),
        makeContext(),
      );

      expect(res.status).toBe(400);
      expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
    });
  });
});

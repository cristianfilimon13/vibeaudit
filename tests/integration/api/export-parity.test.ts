import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
    finding: {
      findMany: (...args: unknown[]) => mockFindingFindMany(...args),
      count: (...args: unknown[]) => mockFindingCount(...args),
    },
  },
}));

import { GET as findingsGET } from "@/app/api/runs/[id]/findings/route";
import { GET as runExportGET } from "@/app/api/runs/[id]/export/route";
import { compileRunExport } from "@/lib/audit/report-render";

interface FixtureFinding {
  id: string;
  findingRef: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
  status: "OPEN" | "FIXED" | "RESOLVED";
  title: string;
  description: string;
  filePath: string;
  lineNumber: number;
  codeSnippet: string;
  suggestion: string;
  lineageStatus: "NEW" | "CARRIED_OVER" | "RESOLVED";
  visibleInReport: boolean;
  sourceMetadata: null;
  qualityStatus: null;
  qualityReasons: null;
  reviewerVerdict: null;
  reviewerReason: null;
  reviewerCitation: null;
}

function request(path: string) {
  return new NextRequest(`http://localhost${path}`);
}

function makeFinding(index: number, lineageStatus: FixtureFinding["lineageStatus"]): FixtureFinding {
  const refPrefix = lineageStatus === "NEW" ? "N" : lineageStatus === "RESOLVED" ? "R" : "C";
  return {
    id: `finding-${index}`,
    findingRef: `${refPrefix}-${String(index).padStart(2, "0")}`,
    severity: index % 5 === 0 ? "INFO" : index % 4 === 0 ? "LOW" : index % 3 === 0 ? "MEDIUM" : index % 2 === 0 ? "HIGH" : "CRITICAL",
    status: "OPEN",
    title: `Visible finding ${index}`,
    description: `Description ${index}`,
    filePath: `src/file-${index}.ts`,
    lineNumber: index,
    codeSnippet: `code(${index});`,
    suggestion: `Suggestion ${index}`,
    lineageStatus,
    visibleInReport: true,
    sourceMetadata: null,
    qualityStatus: null,
    qualityReasons: null,
    reviewerVerdict: null,
    reviewerReason: null,
    reviewerCitation: null,
  };
}

function visibleFindings(): FixtureFinding[] {
  const fresh = Array.from({ length: 6 }, (_, index) => makeFinding(index + 1, "NEW"));
  const carried = Array.from({ length: 8 }, (_, index) => makeFinding(index + 7, "CARRIED_OVER"));
  const fixed: FixtureFinding = {
    ...makeFinding(15, "CARRIED_OVER"),
    findingRef: "F-15",
    status: "FIXED",
    title: "Fixed carried finding",
  };
  const resolved: FixtureFinding = {
    ...makeFinding(16, "RESOLVED"),
    findingRef: "R-16",
    title: "Resolved prior finding",
  };
  return [...fresh, ...carried, fixed, resolved];
}

function makeRun(findings: FixtureFinding[]) {
  return {
    previousRunId: "previous-run",
    completedAt: new Date("2026-05-27T10:00:00.000Z"),
    phasePlan: [["SECURITY"]],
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
        summary: "Six new findings surfaced in this run.",
        auditPrompt: { domain: "SECURITY", name: "Security" },
        findings: [
          ...findings,
          {
            ...makeFinding(99, "NEW"),
            id: "hidden-99",
            findingRef: "HIDDEN-99",
            title: "Hidden duplicate finding",
            visibleInReport: false,
          },
        ],
      },
    ],
  };
}

function exportedIdentities(markdown: string): string[] {
  return [...markdown.matchAll(/^### (.+?) - (.+?) \[/gm)]
    .map((match) => `${match[1]}:${match[2]}`)
    .sort();
}

describe("export parity guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: false } });

    const findings = visibleFindings();
    const run = makeRun(findings);
    mockAuditRunFindFirst.mockResolvedValue(run);
    mockFindingFindMany.mockResolvedValue(
      findings.map((finding) => ({
        ...finding,
        auditResult: { auditPrompt: { domain: "SECURITY", name: "Security" } },
        acceptedRisk: null,
        analyzerRun: null,
      })),
    );
    mockFindingCount.mockResolvedValue(findings.length);
  });

  it("exports the same visible comparative finding identities as the findings API", async () => {
    const findingsRes = await findingsGET(
      request("/api/runs/run-1/findings?domain=SECURITY&limit=100"),
      { params: Promise.resolve({ id: "run-1" }) },
    );
    const exportRes = await runExportGET(
      request("/api/runs/run-1/export?domain=SECURITY"),
      { params: Promise.resolve({ id: "run-1" }) },
    );

    expect(findingsRes.status).toBe(200);
    expect(exportRes.status).toBe(200);

    const findingsBody = await findingsRes.json();
    const expected = findingsBody.data
      .map((finding: FixtureFinding) => `${finding.findingRef}:${finding.title}`)
      .sort();
    const markdown = await exportRes.text();

    expect(expected).toHaveLength(16);
    expect(exportedIdentities(markdown)).toEqual(expected);
    expect(markdown).toContain("Fixed carried finding [FIXED]");
    expect(markdown).toContain("Resolved prior finding [RESOLVED]");
    expect(markdown).toContain("Visible finding 7 [CARRIED OVER]");
    expect(markdown).not.toContain("Hidden duplicate finding");
    expect(mockFindingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ visibleInReport: true }),
        take: 100,
      }),
    );
  });

  it("selects reviewedSeverity in the export route's run query", async () => {
    const exportRes = await runExportGET(
      request("/api/runs/run-1/export?domain=SECURITY"),
      { params: Promise.resolve({ id: "run-1" }) },
    );

    expect(exportRes.status).toBe(200);
    const runQuery = mockAuditRunFindFirst.mock.calls
      .map(([args]) => args as { where?: { id?: string }; select?: Record<string, unknown> })
      .find((args) => args.where?.id === "run-1");
    expect(runQuery).toBeDefined();
    // Without this field the grade below re-scores on raw severity: the
    // compileRunExport case covers the math, this one the query that feeds it.
    expect(runQuery?.select).toMatchObject({
      results: { select: { findings: { select: { reviewedSeverity: true } } } },
    });
  });

  it("derives the export grade from reviewedSeverity when it differs from raw severity", () => {
    const runWith = (reviewedSeverity: string | null) => ({
      previousRunId: null,
      completedAt: new Date("2026-05-27T10:00:00.000Z"),
      phasePlan: [["SECURITY"]],
      refinementRun: { status: "COMPLETED" as const },
      results: [
        {
          id: "result-security",
          createdAt: new Date("2026-05-27T09:00:00.000Z"),
          findingsCompleteAt: new Date("2026-05-27T09:00:00.000Z"),
          markdownRaw: "report",
          grade: "E",
          gradeRefined: null,
          summary: null,
          auditPrompt: { domain: "SECURITY" as const, name: "Security" },
          findings: [
            {
              id: "f1",
              findingRef: "S-1",
              severity: "CRITICAL",
              reviewedSeverity,
              status: "OPEN",
              title: "Reviewed-down finding",
              description: "desc",
              filePath: "src/x.ts",
              lineNumber: 1,
              codeSnippet: "x();",
              suggestion: "fix",
              lineageStatus: "NEW",
              visibleInReport: true,
            },
          ],
        },
      ],
    });

    const reviewedGrade = compileRunExport(runWith("LOW"), { domain: "SECURITY" })[0].grade;
    const rawGrade = compileRunExport(runWith(null), { domain: "SECURITY" })[0].grade;

    // Dropping reviewedSeverity (the old share-export bug) re-scores the same
    // run on the raw CRITICAL → a strictly worse grade than the owner's.
    expect(reviewedGrade).not.toBe(rawGrade);
  });
});

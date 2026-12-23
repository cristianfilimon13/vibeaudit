import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditDomain } from "@/generated/prisma";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import { withTx, type TxClient } from "../helpers/tx-fixture";

// Bug: the comparison listed findings that are still open as resolved or as new
// when a domain failed in only one of the two runs. The real handler runs here on
// real rows, in both directions: only the session is a stand-in.

const dbState = vi.hoisted(() => ({ client: null as unknown }));
const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) throw new Error("Real-DB test client is not set");
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

import { GET as getComparison } from "@/app/api/runs/[id]/compare/[previousId]/route";

const DOMAINS = ["SECURITY", "TESTING", "DEVOPS"] as const satisfies readonly AuditDomain[];

// One copy of a finding is visible per file and line. SECURITY has it in the
// complete run; when SECURITY fails, the copy of TESTING is the visible one.
const MOVED = "SQL built from input";
const IN_BOTH = "No test for the login";
const ONLY_WHERE_AUDITED = "Container runs as root";

interface Comparison {
  classification: string;
  currentRun: { overallGrade: string | null; coverage: RunCoverage };
  previousRun: { overallGrade: string | null; coverage: RunCoverage };
  gradeChanges: {
    domain: AuditDomain;
    currentOutcome: string | null;
    previousOutcome: string | null;
    currentGrade: string | null;
    previousGrade: string | null;
  }[];
  newFindings: { title: string }[];
  resolvedFindings: { title: string }[];
  summary: { newCount: number; resolvedCount: number; carriedCount: number | null };
}

/** The titles of an audited domain, or "FAILED". A domain that is absent has no result. */
type Outcomes = Partial<Record<(typeof DOMAINS)[number], string[] | "FAILED">>;

// `(domain, version)` is unique, and the two runs audit the same domains.
let promptVersion = 910_000;

async function seedProject(tx: TxClient): Promise<{ projectId: string; userId: string }> {
  const user = await tx.user.create({
    data: { email: `partial-compare-${crypto.randomUUID()}@example.com` },
  });
  const project = await tx.project.create({
    data: {
      userId: user.id,
      name: "Partial compare",
      slug: `partial-compare-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-partial-compare",
    },
  });
  return { projectId: project.id, userId: user.id };
}

/** A completed standalone run. Every run stores the grade A, the partial one too. */
async function seedRun(
  tx: TxClient,
  projectId: string,
  slug: string,
  outcomes: Outcomes,
): Promise<string> {
  const at = new Date(`${slug}T10:00:00.000Z`);
  const run = await tx.auditRun.create({
    data: {
      projectId,
      slug,
      status: "COMPLETED",
      phasePlan: [[...DOMAINS]],
      overallGradeRefined: "A",
      createdAt: at,
      completedAt: at,
    },
  });
  for (const domain of DOMAINS) {
    const outcome = outcomes[domain];
    if (outcome === undefined) continue;
    const prompt = await tx.auditPrompt.create({
      data: { domain, name: `${domain} partial compare`, content: "prompt", version: promptVersion++ },
    });
    const result = await tx.auditResult.create({
      data: {
        auditRunId: run.id,
        auditPromptId: prompt.id,
        promptVersion: prompt.version,
        createdAt: at,
        ...(outcome === "FAILED"
          ? { markdownRaw: `# ${domain} Audit Failed\n\nError: The run was interrupted.` }
          : { markdownRaw: "report", gradeRefined: "C", findingsCompleteAt: at }),
      },
    });
    if (outcome === "FAILED") continue;
    for (const title of outcome) {
      await tx.finding.create({
        data: {
          auditResultId: result.id,
          severity: "HIGH",
          category: "partial-compare",
          title,
          description: "d",
          fingerprint: `${result.id}-${title}`,
        },
      });
    }
  }
  return run.id;
}

function compare(currentId: string, previousId: string): Promise<Response> {
  return getComparison(
    new NextRequest(`http://localhost/api/runs/${currentId}/compare/${previousId}`),
    { params: Promise.resolve({ id: currentId, previousId }) },
  );
}

async function comparison(currentId: string, previousId: string): Promise<Comparison> {
  const res = await compare(currentId, previousId);
  expect(res.status).toBe(200);
  return (await res.json()) as Comparison;
}

const titles = (findings: { title: string }[]) => findings.map(({ title }) => title);

/** One project with a complete run, and a run where SECURITY failed and DEVOPS left no result. */
async function seedPair(
  tx: TxClient,
  { onlyComplete = [], onlyPartial = [] }: { onlyComplete?: string[]; onlyPartial?: string[] } = {},
) {
  dbState.client = tx;
  const { projectId, userId } = await seedProject(tx);
  const complete = await seedRun(tx, projectId, "2026-12-15", {
    SECURITY: [MOVED],
    TESTING: [IN_BOTH, ...onlyComplete],
    DEVOPS: [ONLY_WHERE_AUDITED],
  });
  const partial = await seedRun(tx, projectId, "2026-12-16", {
    SECURITY: "FAILED",
    TESTING: [MOVED, IN_BOTH, ...onlyPartial],
  });
  mockGetAuthSession.mockResolvedValue({
    user: { id: userId, role: "USER", isSuperAdmin: false },
  });
  return { complete, partial, userId };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.client = null;
});

describe("GET /api/runs/[id]/compare/[previousId] with one partial run", () => {
  it("counts nothing as new or resolved when only the audited domains changed", async () => {
    await withTx(async (tx) => {
      const { complete, partial } = await seedPair(tx);

      for (const [current, previous] of [
        [partial, complete],
        [complete, partial],
      ]) {
        const body = await comparison(current, previous);

        expect(body.classification).toBe("legacy");
        expect(titles(body.newFindings)).toEqual([]);
        expect(titles(body.resolvedFindings)).toEqual([]);
        expect(body.summary).toEqual({ newCount: 0, resolvedCount: 0, carriedCount: null });
      }
    });
  });

  it("still counts a change in a domain that both runs audited, once per direction", async () => {
    await withTx(async (tx) => {
      const { complete, partial } = await seedPair(tx, {
        onlyComplete: ["Slow test suite"],
        onlyPartial: ["Flaky date test"],
      });

      const afterFailure = await comparison(partial, complete);
      expect(titles(afterFailure.newFindings)).toEqual(["Flaky date test"]);
      expect(titles(afterFailure.resolvedFindings)).toEqual(["Slow test suite"]);

      const afterRetry = await comparison(complete, partial);
      expect(titles(afterRetry.newFindings)).toEqual(["Slow test suite"]);
      expect(titles(afterRetry.resolvedFindings)).toEqual(["Flaky date test"]);
    });
  });

  it("gives the partial run no overall grade and no grade for a domain it did not audit", async () => {
    await withTx(async (tx) => {
      const { complete, partial } = await seedPair(tx);

      const body = await comparison(partial, complete);

      expect(body.previousRun).toMatchObject({ overallGrade: "A", coverage: { complete: true } });
      expect(body.currentRun).toMatchObject({
        overallGrade: null,
        coverage: {
          planned: 3,
          evaluated: 1,
          complete: false,
          notEvaluated: [
            { domain: "SECURITY", outcome: "FAILED" },
            { domain: "DEVOPS", outcome: "MISSING" },
          ],
        },
      });
      const side = (domain: AuditDomain) => body.gradeChanges.find((row) => row.domain === domain);
      expect(body.gradeChanges).toHaveLength(DOMAINS.length);
      expect(side("SECURITY")).toMatchObject({ currentOutcome: "FAILED", currentGrade: null, previousGrade: "C" });
      expect(side("DEVOPS")).toMatchObject({ currentOutcome: "MISSING", currentGrade: null, previousGrade: "C" });
      expect(side("TESTING")).toMatchObject({ currentOutcome: "EVALUATED", currentGrade: "C", previousGrade: "C" });
    });
  });

  it("answers 404 when either run belongs to another account", async () => {
    await withTx(async (tx) => {
      const mine = await seedPair(tx);
      const theirs = await seedPair(tx);
      mockGetAuthSession.mockResolvedValue({
        user: { id: mine.userId, role: "USER", isSuperAdmin: false },
      });

      expect((await compare(mine.partial, mine.complete)).status).toBe(200);
      expect((await compare(mine.partial, theirs.complete)).status).toBe(404);
      expect((await compare(theirs.partial, mine.complete)).status).toBe(404);
      expect((await compare(theirs.partial, theirs.complete)).status).toBe(404);
    });
  });
});

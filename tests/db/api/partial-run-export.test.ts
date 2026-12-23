import { strFromU8, unzipSync } from "fflate";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditDomain } from "@/generated/prisma";
import { withTx, type TxClient } from "../helpers/tx-fixture";

// Bug: the export gave A (95/100) and "No active findings in this domain." to a
// domain whose audit failed, and left out a domain that has no result row. The
// real handlers run here on real rows: only the session is a stand-in.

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

import { GET as exportRun } from "@/app/api/runs/[id]/export/route";
import { GET as exportSeverityCounts } from "@/app/api/runs/[id]/export/severity-counts/route";

const COMPLETED_AT = new Date("2026-12-16T10:00:00.000Z");
const FAILURE_REASON = "The CLI produced more output than the limit (32 MiB).";

const SEC_FILE = "partial-run_sec_2026-12-16.md";
const TEST_FILE = "partial-run_test_2026-12-16.md";
const OPS_FILE = "partial-run_ops_2026-12-16.md";

async function seedRun(tx: TxClient) {
  const user = await tx.user.create({
    data: { email: `partial-export-${crypto.randomUUID()}@example.com` },
  });
  const project = await tx.project.create({
    data: {
      userId: user.id,
      name: "Partial run",
      slug: `partial-export-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-partial-export",
    },
  });
  const run = await tx.auditRun.create({
    data: {
      projectId: project.id,
      slug: "2026-12-16",
      status: "COMPLETED",
      phasePlan: [["SECURITY"], ["TESTING", "DEVOPS"]],
      completedAt: COMPLETED_AT,
    },
  });
  mockGetAuthSession.mockResolvedValue({
    user: { id: user.id, role: "USER", isSuperAdmin: false },
  });
  return run;
}

// `(domain, version)` is unique, and one test can seed the same domain twice.
let promptVersion = 900_000;

async function seedResult(
  tx: TxClient,
  runId: string,
  domain: AuditDomain,
  {
    failed = false,
    createdAt = COMPLETED_AT,
    findings = [],
  }: {
    failed?: boolean;
    createdAt?: Date;
    findings?: { severity: "CRITICAL" | "HIGH" | "MEDIUM"; title: string }[];
  } = {},
) {
  const prompt = await tx.auditPrompt.create({
    data: {
      domain,
      name: `${domain} partial export`,
      content: "prompt",
      version: promptVersion++,
    },
  });
  const result = await tx.auditResult.create({
    data: {
      auditRunId: runId,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      createdAt,
      ...(failed
        ? { markdownRaw: `# ${domain} Audit Failed\n\nError: ${FAILURE_REASON}` }
        : { markdownRaw: "report", gradeRefined: "A", findingsCompleteAt: createdAt }),
    },
  });
  for (const [index, finding] of findings.entries()) {
    await tx.finding.create({
      data: {
        auditResultId: result.id,
        category: "partial-export",
        description: "d",
        fingerprint: `${result.id}-${index}`,
        ...finding,
      },
    });
  }
  return result;
}

function get(runId: string, query = "") {
  return exportRun(new NextRequest(`http://localhost/api/runs/${runId}/export${query}`), {
    params: Promise.resolve({ id: runId }),
  });
}

async function getZip(runId: string, query = ""): Promise<Record<string, string>> {
  const res = await get(runId, query);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/zip");
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  return Object.fromEntries(
    Object.entries(files).map(([name, content]) => [name, strFromU8(content)]),
  );
}

async function getDomainFile(runId: string, domain: AuditDomain): Promise<string> {
  const res = await get(runId, `?domain=${domain}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  return res.text();
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.client = null;
});

describe("GET /api/runs/[id]/export on a partial run", () => {
  describe.each([
    { outcome: "FAILED", reason: FAILURE_REASON },
    { outcome: "MISSING", reason: "No result was recorded for this domain." },
  ])("two domains evaluated, DEVOPS $outcome", ({ outcome, reason }) => {
    async function seedPartialRun(tx: TxClient) {
      dbState.client = tx;
      const run = await seedRun(tx);
      await seedResult(tx, run.id, "SECURITY", {
        findings: [{ severity: "HIGH", title: "Open redirect" }],
      });
      await seedResult(tx, run.id, "TESTING");
      if (outcome === "FAILED") await seedResult(tx, run.id, "DEVOPS", { failed: true });
      return run;
    }

    it("zips one file per domain, and DEVOPS says it was not audited", async () => {
      await withTx(async (tx) => {
        const run = await seedPartialRun(tx);

        const files = await getZip(run.id);

        expect(Object.keys(files)).toEqual([SEC_FILE, TEST_FILE, OPS_FILE]);
        for (const markdown of Object.values(files)) {
          expect(markdown).toContain(
            "Run coverage: 2 of 3 domains audited. Not audited: DEVOPS.\n",
          );
        }
        expect(files[SEC_FILE]).toContain("Grade: D (65/100)");
        expect(files[TEST_FILE]).toContain("Grade: A (95/100)");
        expect(files[OPS_FILE]).toContain(`Status: Not audited\nReason: ${reason}\n`);
        expect(files[OPS_FILE]).not.toMatch(/Grade|Cleanup effort|No active findings/);
      });
    });

    it("?domain= gives the same file as the zip, for every domain of the run", async () => {
      await withTx(async (tx) => {
        const run = await seedPartialRun(tx);
        const files = await getZip(run.id);

        expect(await getDomainFile(run.id, "SECURITY")).toBe(files[SEC_FILE]);
        expect(await getDomainFile(run.id, "TESTING")).toBe(files[TEST_FILE]);
        expect(await getDomainFile(run.id, "DEVOPS")).toBe(files[OPS_FILE]);
      });
    });

    it("?domain= gives 404 for a domain that is not in the run", async () => {
      await withTx(async (tx) => {
        const run = await seedPartialRun(tx);

        expect((await get(run.id, "?domain=LOGGING")).status).toBe(404);
      });
    });

    it("severity=CRITICAL with no match leaves out the evaluated domains and keeps DEVOPS", async () => {
      await withTx(async (tx) => {
        const run = await seedPartialRun(tx);

        const files = await getZip(run.id, "?severity=CRITICAL");

        expect(Object.keys(files)).toEqual([OPS_FILE]);
        expect(files[OPS_FILE]).toContain("Status: Not audited");
        expect((await get(run.id, "?domain=DEVOPS&severity=CRITICAL")).status).toBe(200);
        expect((await get(run.id, "?domain=SECURITY&severity=CRITICAL")).status).toBe(404);
      });
    });
  });

  it("reads only the newest of two live results of one domain", async () => {
    await withTx(async (tx) => {
      dbState.client = tx;
      const run = await seedRun(tx);
      await seedResult(tx, run.id, "SECURITY", {
        createdAt: new Date("2026-12-16T08:00:00.000Z"),
        findings: [{ severity: "CRITICAL", title: "Superseded critical finding" }],
      });
      await seedResult(tx, run.id, "SECURITY", {
        createdAt: new Date("2026-12-16T09:00:00.000Z"),
      });
      await seedResult(tx, run.id, "TESTING");
      await seedResult(tx, run.id, "DEVOPS", { failed: true });

      const countsFor = async (query: string) => {
        const res = await exportSeverityCounts(
          new NextRequest(`http://localhost/api/runs/${run.id}/export/severity-counts${query}`),
          { params: Promise.resolve({ id: run.id }) },
        );
        expect(res.status).toBe(200);
        return res.json();
      };
      const none = { counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 } };
      expect(await countsFor("")).toEqual(none);
      expect(await countsFor("?domain=SECURITY")).toEqual(none);

      const filtered = await getZip(run.id, "?severity=CRITICAL");
      expect(Object.keys(filtered)).toEqual([OPS_FILE]);
      const files = await getZip(run.id);
      expect(files[SEC_FILE]).toContain("Grade: A (95/100)");
      expect(Object.values(files).join("\n")).not.toContain("Superseded critical finding");
    });
  });
});

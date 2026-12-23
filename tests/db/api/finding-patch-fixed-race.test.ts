import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const database = vi.hoisted(() => ({ transaction: null as TxClient | null }));
const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (run: (tx: TxClient | null) => Promise<unknown>) => run(database.transaction),
    get finding() { return database.transaction?.finding; },
    get acceptedRisk() { return database.transaction?.acceptedRisk; },
  },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

vi.mock("@/lib/api/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/helpers")>()),
  getAuthSession: mockGetAuthSession,
}));

import { PATCH } from "@/app/api/findings/[id]/route";

async function seedFinding(tx: TxClient) {
  const user = await tx.user.create({
    data: { email: `finding-patch-${crypto.randomUUID()}@example.com` },
  });
  const project = await tx.project.create({
    data: {
      userId: user.id,
      name: "Finding status race",
      slug: `finding-patch-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-finding-patch-race",
    },
  });
  const run = await tx.auditRun.create({
    data: { projectId: project.id, slug: "run", status: "COMPLETED" },
  });
  const prompt = await tx.auditPrompt.create({
    data: {
      domain: "SECURITY",
      version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
      name: "Security",
      content: "Audit security",
    },
  });
  const result = await tx.auditResult.create({
    data: {
      auditRunId: run.id,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      markdownRaw: "## Grade: C",
      grade: "C",
    },
  });
  const finding = await tx.finding.create({
    data: {
      auditResultId: result.id,
      status: "RESOLVED",
      severity: "HIGH",
      category: "Security",
      title: "Query built from user input",
      description: "The query includes unescaped user input.",
      fingerprint: "finding-patch-race",
    },
  });
  mockGetAuthSession.mockResolvedValue({ user: { id: user.id } });
  return finding;
}

function patchFinding(id: string, data: object = { status: "OPEN" }) {
  return PATCH(
    new NextRequest(`http://localhost/api/findings/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    }),
    { params: Promise.resolve({ id }) },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  database.transaction = null;
  mockGetAuthSession.mockResolvedValue(null);
});

describe("PATCH /api/findings/[id] — a finding fixed after the ownership read", () => {
  it("returns 400 and preserves the real row's FIXED status", async () => {
    await withTx(async (tx) => {
      const finding = await seedFinding(tx);
      const resolvedAt = new Date("2026-12-16T00:00:00.000Z");
      const findFirst = tx.finding.findFirst.bind(tx.finding);
      const read = vi.spyOn(tx.finding, "findFirst").mockImplementationOnce(async (args) => {
        const original = await findFirst(args);
        await tx.finding.update({
          where: { id: finding.id },
          data: { status: "FIXED", resolvedAt },
        });
        return original;
      });

      database.transaction = tx;
      try {
        const response = await patchFinding(finding.id);

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          error: "Fixed findings are locked",
        });
        await expect(tx.finding.findUniqueOrThrow({ where: { id: finding.id } }))
          .resolves.toMatchObject({ status: "FIXED", resolvedAt });
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        read.mockRestore();
        database.transaction = null;
      }
    });
  });

  it("locks a live risk and returns the relation written in the transaction", async () => {
    await withTx(async (tx) => {
      const finding = await seedFinding(tx);
      const { auditRun } = await tx.auditResult.findUniqueOrThrow({
        where: { id: finding.auditResultId },
        select: { auditRun: { select: { projectId: true } } },
      });
      const risk = await tx.acceptedRisk.create({
        data: { projectId: auditRun.projectId, arId: "AR-001", title: "Temporary", domains: ["SECURITY"] },
      });
      database.transaction = tx;
      try {
        const response = await patchFinding(finding.id, { status: "ACCEPTED_RISK", acceptedRiskId: risk.id });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          status: "ACCEPTED_RISK", acceptedRisk: { arId: risk.arId, title: risk.title },
        });
      } finally {
        database.transaction = null;
      }
    });
  });

  it("returns the updated finding when the status stays mutable", async () => {
    await withTx(async (tx) => {
      const finding = await seedFinding(tx);
      database.transaction = tx;
      try {
        const response = await patchFinding(finding.id);

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          id: finding.id,
          status: "OPEN",
          acceptedRisk: null,
          resolvedAt: null,
        });
        await expect(tx.finding.findUniqueOrThrow({ where: { id: finding.id } }))
          .resolves.toMatchObject({ status: "OPEN" });
      } finally {
        database.transaction = null;
      }
    });
  });
});

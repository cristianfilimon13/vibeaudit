/**
 * A manual re-check reads the findings, waits for the model, then writes each
 * verdict. A mark the user sets on a finding while the model works must stay:
 * each verdict lands only while its finding still holds the status the route
 * read. The route test simulates that guard on a mocked client; here the route
 * and applyVerificationResults run against the real DB, with `@/lib/prisma`
 * pointed at the rolled-back test transaction, so the guard is real SQL.
 *
 * rescanFindings (the model call) is mocked. While it "runs", the test changes a
 * finding the way the user's click would.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FindingStatus } from "@/generated/prisma";
import type { RescanResult } from "@/lib/audit/rescan";
import { withTx, type TxClient } from "../helpers/tx-fixture";

const dbState = vi.hoisted(() => ({ client: null as unknown }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (!dbState.client) {
          throw new Error("Real-DB test client is not set");
        }
        if (prop === "$transaction") {
          return (fn: (tx: unknown) => unknown) => fn(dbState.client);
        }
        return Reflect.get(dbState.client as object, prop);
      },
    },
  ),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    RATE_LIMIT_RECHECK_PER_MIN: 10,
    CLONE_BASE_DIR: "/clones",
    AUDIT_RECONCILE_RESCAN_MAX_CALLS: 50,
  }),
}));

const mockEnforceUserRateLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: (...a: unknown[]) => mockEnforceUserRateLimit(...a),
}));

// The per-run lock lives in Redis: always acquired, never lost.
vi.mock("@/lib/audit/recheck-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/recheck-lock")>()),
  acquireRecheckLock: vi.fn(async () => ({ token: "lock", expiresAt: Date.now() + 120_000 })),
  startRecheckLockRenewal: vi.fn(() => ({
    signal: new AbortController().signal,
    assertHeld: vi.fn(async () => undefined),
    stop: vi.fn(),
  })),
  releaseRecheckLock: vi.fn(async () => undefined),
}));

vi.mock("@/lib/audit/anthropic-key", () => ({
  resolveClaudeKeyForRun: vi.fn(async () => ({ source: "managed" })),
  checkByokKeyPreflight: vi.fn(async () => ({ ok: true })),
}));

// A filesystem project re-checks on its working copy; no copy is built here.
vi.mock("@/lib/repo/fs-working-copy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo/fs-working-copy")>()),
  materializeFsWorkingCopy: vi.fn(async () => "/clones/fs/project"),
  isGitWorkingCopy: vi.fn(async () => false),
}));

// This test owns the fixture in an uncommitted transaction. The checkout
// itself has a separate real-connection test in working-copy-lock.test.ts.
vi.mock("@/lib/queue/project-lock", () => ({
  acquireProjectLock: async () => ({
    held: true,
    db: dbState.client,
    signal: new AbortController().signal,
    release: async () => {},
  }),
}));
vi.mock("@/lib/audit/audit-one-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/audit-one-lock")>()),
  readAuditOneLockStrict: async () => ({ status: "idle" }),
}));

const mockRescanFindings = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/rescan", () => ({
  rescanFindings: (...a: unknown[]) => mockRescanFindings(...a),
}));

import { POST as rescan } from "@/app/api/runs/[id]/rescan/route";

type Seeded = { runId: string; findingIds: string[] };

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

function rescanRequest(runId: string, body?: object) {
  return new NextRequest(`http://localhost/api/runs/${runId}/rescan`, {
    method: "POST",
    ...(body
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
}

async function withRealTx<T>(fn: (tx: TxClient) => Promise<T>): Promise<T> {
  return withTx(async (tx) => {
    dbState.client = tx;
    try {
      return await fn(tx);
    } finally {
      dbState.client = null;
    }
  });
}

async function seedRunWithFindings(
  tx: TxClient,
  userId: string,
  statuses: FindingStatus[],
): Promise<Seeded> {
  const project = await tx.project.create({
    data: {
      userId,
      name: `Recheck ${crypto.randomUUID()}`,
      slug: `recheck-${crypto.randomUUID()}`,
      repoPath: "/tmp/vibeaudit-recheck-race",
      repoType: "filesystem",
      repoStatus: "READY",
    },
  });
  const run = await tx.auditRun.create({
    data: { projectId: project.id, slug: `run-${crypto.randomUUID()}`, status: "COMPLETED" },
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
  const findingIds: string[] = [];
  for (const [index, status] of statuses.entries()) {
    const finding = await tx.finding.create({
      data: {
        auditResultId: result.id,
        severity: "HIGH",
        category: "Security",
        title: `Finding ${index}`,
        description: "A query built from user input",
        filePath: `src/route-${index}.ts`,
        fingerprint: `recheck-race-${index}`,
        status,
      },
    });
    findingIds.push(finding.id);
  }
  return { runId: run.id, findingIds };
}

async function seedUser(tx: TxClient) {
  const user = await tx.user.create({
    data: { email: `recheck-${crypto.randomUUID()}@example.com` },
  });
  mockGetAuthSession.mockResolvedValue({
    user: { id: user.id, role: "USER", isSuperAdmin: false },
  });
  return user;
}

function verdict(findingId: string, value: RescanResult["verdict"]): RescanResult {
  return {
    findingId,
    verdict: value,
    confidence: 0.9,
    reasoning: `model says ${value}`,
    evidence: null,
  } as RescanResult;
}

// The model "runs": the user's click lands first, then the verdicts come back.
function checkWhileTheUserMarks(
  tx: TxClient,
  mark: { id: string; status: FindingStatus },
  results: RescanResult[],
) {
  mockRescanFindings.mockImplementation(async () => {
    await tx.finding.update({ where: { id: mark.id }, data: { status: mark.status } });
    return { results };
  });
}

async function statusOf(tx: TxClient, id: string) {
  return tx.finding.findUniqueOrThrow({
    where: { id },
    select: { status: true, sourceMetadata: true, resolvedAt: true },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.client = null;
  mockGetAuthSession.mockResolvedValue(null);
  mockEnforceUserRateLimit.mockResolvedValue(null);
});

describe("POST /api/runs/[id]/rescan — a mark set during an explicit re-check", () => {
  it.each<[string, FindingStatus]>([
    ["an accepted risk", "ACCEPTED_RISK"],
    ["a false positive", "FALSE_POSITIVE"],
    ["a resolve", "RESOLVED"],
  ])("keeps %s the user set while the model ran", async (_label, mark) => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const { runId, findingIds } = await seedRunWithFindings(tx, user.id, ["OPEN", "OPEN"]);
      const [marked, other] = findingIds as [string, string];
      checkWhileTheUserMarks(tx, { id: marked, status: mark }, [
        verdict(marked, "FIXED"),
        verdict(other, "FIXED"),
      ]);

      const response = await rescan(
        rescanRequest(runId, { findingIds: [marked, other] }),
        ctx(runId),
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ checked: 2, verified: 1, skipped: 1, regressed: 0 });
      const kept = await statusOf(tx, marked);
      expect(kept.status).toBe(mark);
      expect(kept.sourceMetadata).toBeNull();
      expect((await statusOf(tx, other)).status).toBe("FIXED");
    });
  });

  it("writes every verdict when nobody changes a finding", async () => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const { runId, findingIds } = await seedRunWithFindings(tx, user.id, ["OPEN", "RESOLVED"]);
      const [open, resolved] = findingIds as [string, string];
      mockRescanFindings.mockResolvedValue({
        results: [verdict(open, "FIXED"), verdict(resolved, "STILL_PRESENT")],
      });

      const response = await rescan(
        rescanRequest(runId, { findingIds: [open, resolved] }),
        ctx(runId),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        verified: 1,
        regressed: 1,
        skipped: 0,
      });
      const fixed = await statusOf(tx, open);
      expect(fixed.status).toBe("FIXED");
      expect(fixed.resolvedAt).toBeInstanceOf(Date);
      expect((await statusOf(tx, resolved)).status).toBe("OPEN");
    });
  });
});

describe("POST /api/runs/[id]/rescan — a mark set during a report-level re-check", () => {
  it("keeps a false positive set on a resolved finding while the model ran", async () => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const { runId, findingIds } = await seedRunWithFindings(tx, user.id, [
        "RESOLVED",
        "RESOLVED",
      ]);
      const [marked, other] = findingIds as [string, string];
      checkWhileTheUserMarks(tx, { id: marked, status: "FALSE_POSITIVE" }, [
        verdict(marked, "STILL_PRESENT"),
        verdict(other, "STILL_PRESENT"),
      ]);

      const response = await rescan(rescanRequest(runId), ctx(runId));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        checked: 2,
        regressed: 1,
        skipped: 1,
      });
      expect((await statusOf(tx, marked)).status).toBe("FALSE_POSITIVE");
      expect((await statusOf(tx, other)).status).toBe("OPEN");
    });
  });
});

describe("POST /api/runs/[id]/rescan — whose findings", () => {
  it("re-checks no finding of another run, even when its id is sent", async () => {
    await withRealTx(async (tx) => {
      const user = await seedUser(tx);
      const mine = await seedRunWithFindings(tx, user.id, ["OPEN"]);
      const other = await seedRunWithFindings(tx, user.id, ["OPEN"]);

      const response = await rescan(
        rescanRequest(mine.runId, { findingIds: other.findingIds }),
        ctx(mine.runId),
      );

      expect(response.status).toBe(400);
      expect(mockRescanFindings).not.toHaveBeenCalled();
      expect((await statusOf(tx, other.findingIds[0]!)).status).toBe("OPEN");
    });
  });

  it("answers 404 for another user's run and changes nothing", async () => {
    await withRealTx(async (tx) => {
      const owner = await seedUser(tx);
      const { runId, findingIds } = await seedRunWithFindings(tx, owner.id, ["OPEN"]);
      await seedUser(tx); // signs in as a stranger

      const response = await rescan(rescanRequest(runId, { findingIds }), ctx(runId));

      expect(response.status).toBe(404);
      expect(mockRescanFindings).not.toHaveBeenCalled();
      expect((await statusOf(tx, findingIds[0]!)).status).toBe("OPEN");
    });
  });

  it("answers 401 without a session", async () => {
    await withRealTx(async (tx) => {
      const owner = await seedUser(tx);
      const { runId, findingIds } = await seedRunWithFindings(tx, owner.id, ["OPEN"]);
      mockGetAuthSession.mockResolvedValue(null);

      const response = await rescan(rescanRequest(runId, { findingIds }), ctx(runId));

      expect(response.status).toBe(401);
      expect(mockRescanFindings).not.toHaveBeenCalled();
    });
  });
});

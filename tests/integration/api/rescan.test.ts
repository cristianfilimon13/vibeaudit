import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));


const acquireLock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/project-lock", () => ({ acquireProjectLock: acquireLock }));
const releaseProject = vi.fn();
const projectSignal = new AbortController().signal;
beforeEach(() => {
  acquireLock.mockResolvedValue({ held: true, release: releaseProject, signal: projectSignal });
});

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockRescanFindings = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/rescan", () => ({
  rescanFindings: mockRescanFindings,
}));

// Backpressure deps — default-allow so existing cases are unaffected.
const mockEnforceUserRateLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: (...a: unknown[]) => mockEnforceUserRateLimit(...a),
}));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    RATE_LIMIT_RECHECK_PER_MIN: 5,
    CLONE_BASE_DIR: "/clones",
    AUDIT_RECONCILE_RESCAN_MAX_CALLS: 50,
  }),
}));

// A re-check on the instance key checks the project's cap first. Default: within
// the cap. The cap itself is pinned in rescan-cap.test.ts.
const mockAssertWithinCap = vi.hoisted(() => vi.fn());
vi.mock("@/lib/usage/enforce", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/usage/enforce")>();
  return {
    ...original,
    assertWithinCap: (...a: unknown[]) => mockAssertWithinCap(...a),
  };
});

// A run with no recorded engine re-checks on the deployment's engine. Default: a
// CLI engine, as on a deployment with no engine configured.
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/backend", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/backend")>();
  return {
    ...original,
    resolveAuditBackend: (...a: unknown[]) => mockResolveAuditBackend(...a),
  };
});

const mockAcquireRecheckLock = vi.hoisted(() => vi.fn());
const mockReleaseRecheckLock = vi.hoisted(() => vi.fn());
const mockStartRecheckLockRenewal = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/recheck-lock", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/recheck-lock")>();
  return {
    ...original,
    acquireRecheckLock: (...a: unknown[]) => mockAcquireRecheckLock(...a),
    releaseRecheckLock: (...a: unknown[]) => mockReleaseRecheckLock(...a),
    startRecheckLockRenewal: (...a: unknown[]) => mockStartRecheckLockRenewal(...a),
  };
});

const mockResolveKey = vi.hoisted(() => vi.fn());
const mockCheckByokKeyPreflight = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ ok: true })
);

vi.mock("@/lib/audit/anthropic-key", () => ({
  // The route resolves the payer from the run's keySource.
  resolveClaudeKeyForRun: (...a: unknown[]) => mockResolveKey(...a),
  checkByokKeyPreflight: (...a: unknown[]) => mockCheckByokKeyPreflight(...a),
}));

const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
// The route looks up two runs: the one it re-checks, and an active run of the
// project (the status filter tells the two queries apart).
const mockActiveRunFindFirst = vi.hoisted(() => vi.fn());
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockFindingUpdateMany = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

interface MockFindingDelegate {
  findMany: (...args: unknown[]) => unknown;
  updateMany: (...args: unknown[]) => unknown;
  groupBy: (...args: unknown[]) => unknown;
}

interface MockTransactionClient {
  finding: Pick<MockFindingDelegate, "updateMany" | "groupBy">;
}

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findFirst: (args: { where: { status?: unknown } }) =>
        args.where.status ? mockActiveRunFindFirst(args) : mockAuditRunFindFirst(args),
    },
    finding: {
      findMany: (...a: unknown[]) => mockFindingFindMany(...a),
      updateMany: (...a: unknown[]) => mockFindingUpdateMany(...a),
      groupBy: (...a: unknown[]) => mockFindingGroupBy(...a),
    },
    $transaction: (callback: (client: MockTransactionClient) => unknown) =>
      mockTransaction(callback),
  },
}));

// A filesystem project re-checks against its working copy, never
// the source path. The copy is refreshed first: a re-check on an old copy
// would report a fixed finding as still present. The real
// FsWorkingCopyError class is kept.
const mockEnsureFsWorkingCopy = vi.hoisted(() => vi.fn());
const mockMaterializeFsWorkingCopy = vi.hoisted(() => vi.fn());
const mockIsGitWorkingCopy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/fs-working-copy", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/repo/fs-working-copy")>();
  return {
    ...original,
    ensureFsWorkingCopy: (...a: unknown[]) => mockEnsureFsWorkingCopy(...a),
    materializeFsWorkingCopy: (...a: unknown[]) => mockMaterializeFsWorkingCopy(...a),
    isGitWorkingCopy: (...a: unknown[]) => mockIsGitWorkingCopy(...a),
  };
});

// A GitHub project re-checks on its managed clone, fetched first: a re-check on
// the commit of the last audit would report a pushed fix as still present.
const mockGetCredentialForProject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/credentials", async () => {
  const errors = await vi.importActual<typeof import("@/lib/github/errors")>(
    "@/lib/github/errors"
  );
  return {
    ...errors,
    getCredentialForProject: (...a: unknown[]) => mockGetCredentialForProject(...a),
  };
});
const mockFetchLatest = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-manager", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/repo-manager")>();
  return { ...original, fetchProjectBranch: (...a: unknown[]) => mockFetchLatest(...a) };
});
// The fail-open display read must not guard the fetch: only the strict one is mocked.
const mockReadAuditOneLockStrict = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/audit-one-lock", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit/audit-one-lock")>();
  return {
    AuditOneLockUnreadableError: original.AuditOneLockUnreadableError,
    readAuditOneLockStrict: (...a: unknown[]) => mockReadAuditOneLockStrict(...a),
  };
});

// The GitHub access check is mocked; its answer helper is real. Default: the
// access is confirmed.
const mockCheckProjectGithubAccess = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-access", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/repo-access")>();
  return {
    ...original,
    checkProjectGithubAccess: (...a: unknown[]) => mockCheckProjectGithubAccess(...a),
  };
});

import { POST } from "@/app/api/runs/[id]/rescan/route";
import { AuditOneLockUnreadableError } from "@/lib/audit/audit-one-lock";
import { RecheckLockLostError } from "@/lib/audit/recheck-lock";
import { FsWorkingCopyError } from "@/lib/repo/fs-working-copy";
import { CloneRebuildError } from "@/lib/github/ensure-safe-clone";
import { CloneMissingError, MissingPatError, RemoteBranchNotFoundError } from "@/lib/github/errors";

const mockSession = { user: { id: "user-1" } };

const mockRun = {
  id: "run-1",
  status: "COMPLETED",
  deletedAt: null,
  project: {
    id: "project-1",
    repoType: "filesystem",
    repoPath: "/tmp/test-repo",
    branch: "main",
    name: "Test",
  },
};

const mockFindings = [
  {
    id: "f1",
    title: "SQL Injection",
    description: "Unsafe query",
    filePath: "src/db.ts",
    lineNumber: 10,
    codeSnippet: "db.raw(input)",
    suggestion: "Use parameterized queries",
    severity: "CRITICAL",
    findingRef: "C-01",
  },
  {
    id: "f2",
    title: "Missing auth",
    description: "No auth check",
    filePath: "src/api.ts",
    lineNumber: 5,
    codeSnippet: null,
    suggestion: "Add auth",
    severity: "HIGH",
    findingRef: "H-01",
  },
];

const githubRun = {
  ...mockRun,
  branch: "main",
  project: {
    ...mockRun.project,
    repoType: "github_pat",
    repoPath: "https://github.com/acme/app",
  },
};

const heldLease = { token: "lock-token", expiresAt: Date.now() + 120_000 };
const renewalController = { current: new AbortController() };
const mockAssertHeld = vi.fn();
const mockStopRenewal = vi.fn();

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

const makePost = (body?: object) =>
  new NextRequest("http://localhost/api/runs/run-1/rescan", {
    method: "POST",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(mockSession);
  mockEnforceUserRateLimit.mockResolvedValue(null); // default: not limited
  mockAssertWithinCap.mockResolvedValue({ ok: true, currentSpend: 0, effectiveCap: null });
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_cli",
    backend: "claude_cli",
    source: "auto",
  });
  mockAcquireRecheckLock.mockResolvedValue(heldLease); // default: acquired
  renewalController.current = new AbortController();
  mockAssertHeld.mockReset().mockResolvedValue(undefined); // default: never lost
  mockStartRecheckLockRenewal.mockImplementation(() => ({
    signal: renewalController.current.signal,
    assertHeld: mockAssertHeld,
    stop: mockStopRenewal,
  }));
  mockReleaseRecheckLock.mockResolvedValue(undefined);
  mockAuditRunFindFirst.mockResolvedValue(mockRun);
  mockActiveRunFindFirst.mockResolvedValue(null); // default: no active run
  mockReadAuditOneLockStrict.mockResolvedValue({ status: "idle" });
  mockGetCredentialForProject.mockResolvedValue({ kind: "pat", token: "ghp_secret" });
  mockCheckProjectGithubAccess.mockResolvedValue({ ok: true });
  mockFetchLatest.mockResolvedValue(undefined);
  mockMaterializeFsWorkingCopy.mockResolvedValue("/clones/fs/project-1");
  mockIsGitWorkingCopy.mockResolvedValue(false);
  mockResolveKey.mockResolvedValue({ source: "managed" });
  mockCheckByokKeyPreflight.mockResolvedValue({ ok: true });
  mockFindingFindMany.mockResolvedValue(mockFindings);
  mockFindingUpdateMany.mockResolvedValue({ count: 1 });
  mockFindingGroupBy.mockResolvedValue([]);
  mockTransaction.mockImplementation((callback: (client: MockTransactionClient) => unknown) =>
    callback({
      finding: {
        updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
        groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
      },
    })
  );

  mockRescanFindings.mockResolvedValue({
    results: [
      { findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Fixed" },
      { findingId: "f2", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "Still there" },
    ],
    droppedDueToBudget: 0,
    costUsd: "0",
  });
});

describe("POST /api/runs/[id]/rescan", () => {
  it.each([mockRun, githubRun])("refuses a busy checkout before reading $project.repoType", async (run) => {
    mockAuditRunFindFirst.mockResolvedValue(run);
    acquireLock.mockResolvedValueOnce({ held: false, release: releaseProject });
    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "audit_in_progress" });
    expect(mockMaterializeFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledOnce();
  });

  it("retains checkout ownership until an aborted re-check stops reading", async () => {
    let finish!: () => void;
    mockRescanFindings.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finish = resolve;
      renewalController.current.abort(new RecheckLockLostError("run-1"));
    }));

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(409);
    expect(releaseProject).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(releaseProject).toHaveBeenCalledOnce());
  });

  // --- AUTH ---

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when run not found or belongs to another user", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);
    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(404);
  });

  // --- VALIDATION ---

  it("returns 400 when run is not COMPLETED", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ ...mockRun, status: "RUNNING" });
    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("completed");
  });

  it("returns 400 when no resolved findings exist", async () => {
    mockFindingFindMany.mockResolvedValue([]);
    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("No findings");
  });

  it("returns 400 for invalid request body", async () => {
    const req = new NextRequest("http://localhost/api/runs/run-1/rescan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not valid json",
    });
    const res = await POST(req, makeCtx("run-1"));
    expect(res.status).toBe(400);
  });

  describe("the Content-Type of the body", () => {
    const postWithType = (contentType: string) =>
      new NextRequest("http://localhost/api/runs/run-1/rescan", {
        method: "POST",
        headers: { "content-type": contentType },
        body: JSON.stringify({ findingIds: ["f1"] }),
      });

    it("re-checks a request with no body and no Content-Type, as before", async () => {
      const req = makePost();
      expect(req.headers.get("content-type")).toBeNull();

      const res = await POST(req, makeCtx("run-1"));

      expect(res.status).toBe(200);
      expect(mockRescanFindings).toHaveBeenCalledOnce();
    });

    // A CORS-safelisted type reaches the route without a preflight.
    it.each(["text/plain", "text/plain; a=application/json"])(
      "refuses a body sent as %j with 400 before any work",
      async (contentType) => {
        const res = await POST(postWithType(contentType), makeCtx("run-1"));

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Content-Type must be application/json" });
        expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
        expect(mockAcquireRecheckLock).not.toHaveBeenCalled();
        expect(mockRescanFindings).not.toHaveBeenCalled();
      }
    );

    it.each(["application/json", "application/json; charset=utf-8"])(
      "re-checks the findings of a body sent as %j, as before",
      async (contentType) => {
        const res = await POST(postWithType(contentType), makeCtx("run-1"));

        expect(res.status).toBe(200);
        const findManyCall = mockFindingFindMany.mock.calls[0][0];
        expect(findManyCall.where.id).toEqual({ in: ["f1"] });
        expect(mockRescanFindings).toHaveBeenCalledOnce();
      }
    );
  });

  // --- HAPPY PATH (batch — no findingIds) ---

  it("rescans all RESOLVED findings when no findingIds provided", async () => {
    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(200);

    // Verify query filtered by visible RESOLVED status
    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where.status).toBe("RESOLVED");
    expect(findManyCall.where.visibleInReport).toBe(true);
    expect(findManyCall.where.auditResult.auditRunId).toBe("run-1");
    expect(findManyCall.take).toBeUndefined();

    // Verify rescanFindings was called with correct args
    expect(mockRescanFindings).toHaveBeenCalledOnce();
    const [findings, repoPath] = mockRescanFindings.mock.calls[0];
    expect(findings).toHaveLength(2);
    expect(repoPath).toBe("/clones/fs/project-1");
    expect(mockMaterializeFsWorkingCopy).toHaveBeenCalledWith({
      projectId: "project-1",
      sourcePath: "/tmp/test-repo",
      branch: "main",
    }, { signal: expect.any(AbortSignal) });
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
  });

  it("re-checks a GitHub project on its managed clone and makes no filesystem copy", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...mockRun,
      project: { ...mockRun.project, repoType: "github_pat", repoPath: "acme/app" },
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    const [, repoPath] = mockRescanFindings.mock.calls[0];
    expect(repoPath).toMatch(/[\\/]project-1$/);
    expect(repoPath).not.toMatch(/[\\/]fs[\\/]project-1$/);
    expect(mockMaterializeFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockEnsureFsWorkingCopy).not.toHaveBeenCalled();
  });

  it("answers 400 with the error code when the working copy cannot be made", async () => {
    mockMaterializeFsWorkingCopy.mockRejectedValue(
      new FsWorkingCopyError("source_unreadable", "cannot read the source directory /tmp/test-repo")
    );

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/^source_unreadable:/);
    // A fixed message: the server's paths never reach the client.
    expect(body.error).not.toContain("/tmp/test-repo");
    expect(body.errors).toEqual({ code: "source_unreadable" });
    expect(mockRescanFindings).not.toHaveBeenCalled();
    // The copy is made under the lock, and the lock is released on the failure.
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("disables the rescan budget cap on the manual re-check path", async () => {
    // rescanFindings has a default rescan budget. The route must pass
    // budgetUsd:0 so a report-level re-check never silently drops findings
    // over the cap.
    await POST(makePost(), makeCtx("run-1"));

    const opts = mockRescanFindings.mock.calls[0][2];
    expect(opts.budgetUsd).toBe(0);
  });

  it("disables the budget cap on the explicit-findingIds path too", async () => {
    await POST(makePost({ findingIds: ["f1"] }), makeCtx("run-1"));

    const opts = mockRescanFindings.mock.calls[0][2];
    expect(opts.budgetUsd).toBe(0);
  });

  it.each([
    ["filesystem", mockRun],
    ["github_pat", githubRun],
  ])(
    "passes the project's graph store path, not a path in the repo, for a %s project",
    async (_repoType, run) => {
      mockAuditRunFindFirst.mockResolvedValue(run);

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      const [, repoPath, opts] = mockRescanFindings.mock.calls[0];
      expect(opts.graphDbPath).toBe(
        path.join("/clones", "graphs", "project-1", "graph.sqlite")
      );
      expect(opts.graphDbPath.startsWith(`${repoPath}${path.sep}`)).toBe(false);
    }
  );

  it("returns correct summary in response", async () => {
    const res = await POST(makePost(), makeCtx("run-1"));
    const body = await res.json();

    expect(body.verified).toBe(1); // f1 FIXED
    expect(body.regressed).toBe(1); // f2 STILL_PRESENT
    expect(body.partial).toBe(0);
    expect(body.skipped).toBe(0);
    expect(body.checked).toBe(2);
    expect(body.results).toHaveLength(2);
    expect(body.summary).toBeDefined();
  });

  it("keeps the status on a failed re-check and reports it apart from the verdicts", async () => {
    mockRescanFindings.mockResolvedValue({
      results: [
        { findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Fixed" },
        {
          findingId: "f2",
          verdict: "STILL_PRESENT",
          confidence: "LOW",
          reasoning: "Automated re-verification failed. Cause: no result after 6 turn(s)",
          evidence: null,
          failed: true,
        },
      ],
      droppedDueToBudget: 0,
      costUsd: "0",
    });

    const res = await POST(makePost(), makeCtx("run-1"));
    const body = await res.json();

    expect(body).toMatchObject({ checked: 2, verified: 1, regressed: 0, failed: 1 });
    const byId = (id: string) => body.results.find((r: { findingId: string }) => r.findingId === id);
    expect(byId("f2").failed).toBe(true);
    expect(byId("f1").failed).toBe(false);
    const f2Update = mockFindingUpdateMany.mock.calls.find((c) => c[0].where.id === "f2");
    expect(f2Update![0].data).not.toHaveProperty("status");
  });

  it("forwards cited evidence on each result", async () => {
    const evidence = { file: "src/app/api/runs/route.ts", line: 42, quote: "isAllowedHost(host)" };
    mockRescanFindings.mockResolvedValue({
      results: [
        { findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Fixed", evidence },
        { findingId: "f2", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "Still there", evidence: null },
      ],
      droppedDueToBudget: 0,
      costUsd: "0",
    });

    const res = await POST(makePost(), makeCtx("run-1"));
    const body = await res.json();

    const fixed = body.results.find((r: { findingId: string }) => r.findingId === "f1");
    const still = body.results.find((r: { findingId: string }) => r.findingId === "f2");
    expect(fixed.evidence).toEqual(evidence);
    expect(still.evidence).toBeNull();
  });

  // --- HAPPY PATH (specific findingIds) ---

  it("rescans specific findings when findingIds provided", async () => {
    const res = await POST(makePost({ findingIds: ["f1"] }), makeCtx("run-1"));
    expect(res.status).toBe(200);

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where.id).toEqual({ in: ["f1"] });
    expect(findManyCall.where.status).toEqual({ in: ["OPEN", "RESOLVED"] });
    expect(findManyCall.take).toBe(1);
  });

  it("restricts explicit re-check to OPEN and RESOLVED status only", async () => {
    await POST(makePost({ findingIds: ["f1"] }), makeCtx("run-1"));

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where).toMatchObject({
      id: { in: ["f1"] },
      status: { in: ["OPEN", "RESOLVED"] },
    });
  });

  it("an explicit re-check guards each finding with the status read at fetch", async () => {
    mockFindingFindMany.mockResolvedValue([
      { ...mockFindings[0], status: "OPEN" },
      { ...mockFindings[1], status: "RESOLVED" },
    ]);

    const res = await POST(makePost({ findingIds: ["f1", "f2"] }), makeCtx("run-1"));
    expect(res.status).toBe(200);

    expect(mockFindingFindMany.mock.calls[0][0].select.status).toBe(true);
    const whereOf = (id: string) =>
      mockFindingUpdateMany.mock.calls.find((c) => c[0].where.id === id)![0].where;
    expect(whereOf("f1").status).toBe("OPEN");
    expect(whereOf("f2").status).toBe("RESOLVED");
  });

  it("a mark set while an explicit re-check runs stays", async () => {
    // f1 was OPEN at fetch; the user accepts the risk before the verdict lands.
    const live: Record<string, string> = { f1: "ACCEPTED_RISK", f2: "RESOLVED" };
    mockFindingFindMany.mockResolvedValue([
      { ...mockFindings[0], status: "OPEN" },
      { ...mockFindings[1], status: "RESOLVED" },
    ]);
    mockFindingUpdateMany.mockImplementation(
      async ({ where }: { where: { id: string; status: unknown } }) => {
        const status = live[where.id];
        const matches =
          typeof where.status === "string"
            ? where.status === status
            : (where.status as { not: string }).not !== status;
        return { count: matches ? 1 : 0 };
      }
    );

    const res = await POST(makePost({ findingIds: ["f1", "f2"] }), makeCtx("run-1"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.skipped).toBe(1);
    expect(body.verified).toBe(0);
    expect(body.regressed).toBe(1);
  });

  // --- VERDICT APPLICATION ---

  it("marks FIXED findings as fixed and clears acceptedRiskId", async () => {
    await POST(makePost(), makeCtx("run-1"));

    const f1Update = mockFindingUpdateMany.mock.calls.find(
      (c) => c[0].where.id === "f1"
    );
    expect(f1Update).toBeDefined();
    expect(f1Update![0].data.resolvedAt).toBeInstanceOf(Date);
    expect(f1Update![0].data.status).toBe("FIXED");
    expect(f1Update![0].data.acceptedRiskId).toBeNull();
    expect(f1Update![0].where.status).toBe("RESOLVED");
  });

  it("reverts STILL_PRESENT findings to OPEN and clears acceptedRiskId", async () => {
    await POST(makePost(), makeCtx("run-1"));

    const f2Update = mockFindingUpdateMany.mock.calls.find(
      (c) => c[0].where.id === "f2"
    );
    expect(f2Update).toBeDefined();
    expect(f2Update![0].data.status).toBe("OPEN");
    expect(f2Update![0].data.resolvedAt).toBeNull();
    expect(f2Update![0].data.acceptedRiskId).toBeNull();
  });

  it("reverts PARTIALLY_FIXED findings to OPEN", async () => {
    mockRescanFindings.mockResolvedValue({
      results: [
        { findingId: "f1", verdict: "PARTIALLY_FIXED", confidence: "MEDIUM", reasoning: "Half done" },
      ],
      droppedDueToBudget: 0,
      costUsd: "0",
    });
    mockFindingFindMany.mockResolvedValue([mockFindings[0]]);

    const res = await POST(makePost(), makeCtx("run-1"));
    const body = await res.json();

    expect(body.partial).toBe(1);

    const updateCall = mockFindingUpdateMany.mock.calls[0][0];
    expect(updateCall.data.status).toBe("OPEN");
    expect(updateCall.data.resolvedAt).toBeNull();
  });

  it("reopens findings not in Claude response", async () => {
    mockRescanFindings.mockResolvedValue({
      results: [
        // Only f1 in response, f2 missing
        { findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Fixed" },
      ],
      droppedDueToBudget: 0,
      costUsd: "0",
    });

    const res = await POST(makePost(), makeCtx("run-1"));
    const body = await res.json();

    expect(body.regressed).toBe(1);
    expect(mockFindingUpdateMany).toHaveBeenCalledTimes(2);
    const f2Update = mockFindingUpdateMany.mock.calls.find(
      (c) => c[0].where.id === "f2"
    );
    expect(f2Update![0].data.status).toBe("OPEN");
  });

  // --- findMany has take ---

  it("limits explicit finding query with take", async () => {
    await POST(makePost({ findingIds: ["f1", "f2"] }), makeCtx("run-1"));

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.take).toBe(2);
  });

  it("deduplicates findingIds before querying", async () => {
    await POST(makePost({ findingIds: ["f1", "f1", "f2"] }), makeCtx("run-1"));

    const findManyCall = mockFindingFindMany.mock.calls[0][0];
    expect(findManyCall.where.id).toEqual({ in: ["f1", "f2"] });
    expect(findManyCall.take).toBe(2);
  });

  it("returns 400 when findingIds exceeds 100 items", async () => {
    const tooMany = Array.from({ length: 101 }, (_, i) => `f${i}`);
    const res = await POST(makePost({ findingIds: tooMany }), makeCtx("run-1"));
    expect(res.status).toBe(400);
  });

  it("scopes run lookup to owned non-deleted project", async () => {
    await POST(makePost(), makeCtx("run-1"));

    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          project: { userId: "user-1", deletedAt: null },
        }),
      })
    );
  });

  // --- ERROR HANDLING ---

  it("returns 500 when rescanFindings throws", async () => {
    mockRescanFindings.mockRejectedValue(new Error("Claude timeout"));

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(500);
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  // --- BYOK key threading (manual recheck path) ---

  const byokRun = {
    id: "run-1",
    status: "COMPLETED",
    deletedAt: null,
    engine: "claude_api",
    keySource: "byok",
    project: {
      id: "project-1",
      userId: "user-1",
      useByok: true,
      repoType: "filesystem",
      repoPath: "/tmp/test-repo",
      branch: "main",
      name: "Test",
    },
  };

  it("derives the payer from run.keySource even after project.useByok is toggled off", async () => {
    // Run launched as BYOK; the user later disabled BYOK on the project. The
    // re-check must still resolve via the run (byok), not the project (managed).
    mockAuditRunFindFirst.mockResolvedValue({
      ...byokRun,
      keySource: "byok",
      project: { ...byokRun.project, useByok: false },
    });
    mockResolveKey.mockResolvedValue({ source: "byok", apiKey: "sk-test" });

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(200);

    // Resolver received the run carrying keySource:"byok" (not project.useByok).
    expect(mockResolveKey).toHaveBeenCalledTimes(1);
    expect(mockResolveKey.mock.calls[0][0]).toMatchObject({ keySource: "byok" });
    const opts = mockRescanFindings.mock.calls[0][2];
    expect(opts.keyConfig).toMatchObject({ keySource: "byok", apiKey: "sk-test" });
  });

  it("resolves and threads the BYOK key + engine into rescanFindings for a BYOK claude_api run", async () => {
    mockAuditRunFindFirst.mockResolvedValue(byokRun);
    mockResolveKey.mockResolvedValue({ source: "byok", apiKey: "sk-test" });

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(200);

    expect(mockResolveKey).toHaveBeenCalledTimes(1);
    const opts = mockRescanFindings.mock.calls[0][2];
    expect(opts).toMatchObject({
      engine: "claude_api",
      keyConfig: { keySource: "byok", apiKey: "sk-test" },
    });
  });

  it("includes useByok + userId in the run/project select (so the key is resolvable)", async () => {
    mockAuditRunFindFirst.mockResolvedValue(byokRun);
    mockResolveKey.mockResolvedValue({ source: "byok", apiKey: "sk-test" });

    await POST(makePost(), makeCtx("run-1"));

    const select = mockAuditRunFindFirst.mock.calls[0][0].include.project.select;
    expect(select).toMatchObject({ userId: true, useByok: true });
  });

  it("does NOT resolve a key for a CLI run, threading managed key source", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...byokRun,
      engine: "claude_cli",
    });

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(200);

    expect(mockResolveKey).not.toHaveBeenCalled();
    const opts = mockRescanFindings.mock.calls[0][2];
    expect(opts).toMatchObject({
      engine: "claude_cli",
      keyConfig: { keySource: "managed" },
    });
  });

  // The BYOK pre-flight gate mirrors the resolver's immutable
  // decision (run.keySource), not the mutable project.useByok. These pin both
  // directions of that fix.
  it("does NOT pre-flight (nor 403) a managed run even if project.useByok is on with an invalid key", async () => {
    // keySource is the authority: a managed run never resolves to BYOK, so a
    // stale-invalid user key on a since-toggled-on project must not block it.
    mockAuditRunFindFirst.mockResolvedValue({
      ...byokRun,
      keySource: "managed",
      project: { ...byokRun.project, useByok: true },
    });
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "invalid" });

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(200);
    // Gate evaluated keySource (managed) → BYOK pre-flight skipped entirely.
    expect(mockCheckByokKeyPreflight).not.toHaveBeenCalled();
  });

  it("STILL pre-flights a BYOK run after project.useByok is toggled off (returns 403 on invalid key)", async () => {
    // keySource:"byok" means the resolver will attempt BYOK regardless of the
    // project toggle — so the pre-flight must fire and reject up front (403),
    // not fall through to a generic 500 from the resolver mid-rescan.
    mockAuditRunFindFirst.mockResolvedValue({
      ...byokRun,
      keySource: "byok",
      project: { ...byokRun.project, useByok: false },
    });
    mockCheckByokKeyPreflight.mockResolvedValue({ ok: false, reason: "invalid" });

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(403);
    // Pre-flight fired (gate read keySource, not project.useByok) and short-
    // circuited before the resolver ran.
    expect(mockCheckByokKeyPreflight).toHaveBeenCalledTimes(1);
    expect(mockResolveKey).not.toHaveBeenCalled();
  });

  // --- BACKPRESSURE ---

  it("returns the rate-limit response when the user is over the recheck limit", async () => {
    const limitResponse = Response.json({ error: "Too many" }, { status: 429 });
    mockEnforceUserRateLimit.mockResolvedValue(limitResponse);

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(429);
    // Short-circuits before any re-check work.
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockEnforceUserRateLimit).toHaveBeenCalledWith(
      "user-1",
      "manual-recheck",
      expect.objectContaining({ maxRequests: 5 })
    );
  });

  it("refuses (400) the implicit all-resolved path when over the 200 limit — no truncation", async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({
      id: `f${i}`,
      title: "Bug",
      description: "d",
      filePath: "src/a.ts",
      lineNumber: 1,
      codeSnippet: null,
      suggestion: null,
      severity: "LOW",
      findingRef: null,
    }));
    mockFindingFindMany.mockResolvedValue(many);

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("201");
    expect(body.error).toMatch(/findingIds/);
    // Never partially re-checks — refuse loudly, don't truncate.
    expect(mockRescanFindings).not.toHaveBeenCalled();
  });

  it("does NOT apply the 200 bound to the explicit findingIds path", async () => {
    // Explicit mode is already capped at 100 by the schema; the implicit bound
    // must not also fire there. 2 findings, explicit → runs normally.
    const res = await POST(makePost({ findingIds: ["f1", "f2"] }), makeCtx("run-1"));
    expect(res.status).toBe(200);
    expect(mockRescanFindings).toHaveBeenCalledOnce();
  });

  // --- IDEMPOTENCY LOCK ---

  it("returns 409 when a re-check for the run is already in progress", async () => {
    mockAcquireRecheckLock.mockResolvedValue(null); // lock held by a concurrent call

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(409);
    // No spend when the lock is held.
    expect(mockRescanFindings).not.toHaveBeenCalled();
  });

  it("leaves the working copy alone when another re-check holds the lock", async () => {
    mockAcquireRecheckLock.mockResolvedValue(null);

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    // A refresh here would swap the code under the re-check that holds the lock.
    expect(mockMaterializeFsWorkingCopy).not.toHaveBeenCalled();
  });

  it("releases the lock after a successful re-check", async () => {
    await POST(makePost(), makeCtx("run-1"));
    expect(releaseProject).toHaveBeenCalledOnce();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("releases the lock even when rescanFindings throws", async () => {
    mockRescanFindings.mockRejectedValue(new Error("Claude timeout"));

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(500);
    expect(releaseProject).toHaveBeenCalledOnce();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("a GitHub project makes no working copy", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...mockRun,
      project: { ...mockRun.project, repoType: "github_pat", repoPath: "acme/app" },
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockMaterializeFsWorkingCopy).not.toHaveBeenCalled();
  });

  it("tells the user a git source is re-checked at its last commit", async () => {
    mockIsGitWorkingCopy.mockResolvedValue(true);

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockIsGitWorkingCopy).toHaveBeenCalledWith("/clones/fs/project-1");
    const body = await res.json();
    expect(body.notice).toMatch(/last commit/);
    expect(body.notice).toContain("main");
    expect(body.notice).toMatch(/uncommitted/i);
  });

  it("adds no notice for a non-git source or a GitHub project", async () => {
    const plain = await (await POST(makePost(), makeCtx("run-1"))).json();
    expect(plain.notice).toBeUndefined();

    // A managed GitHub clone is a git repository too: the route must not ask.
    mockIsGitWorkingCopy.mockResolvedValue(true);
    mockAuditRunFindFirst.mockResolvedValue({
      ...mockRun,
      project: { ...mockRun.project, repoType: "github_pat", repoPath: "acme/app" },
    });
    const github = await (await POST(makePost(), makeCtx("run-1"))).json();
    expect(github.notice).toBeUndefined();
  });

  // --- GITHUB SOURCE: FETCH BEFORE THE RE-CHECK ---

  it.each([
    ["github_pat", { kind: "pat", token: "ghp_secret" }],
    ["github_app", { kind: "app", token: "ghs_secret", installationId: BigInt(7) }],
  ])("fetches the branch of a %s project before it reads the code", async (repoType, credential) => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...githubRun,
      project: { ...githubRun.project, repoType },
    });
    mockGetCredentialForProject.mockResolvedValue(credential);

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockGetCredentialForProject).toHaveBeenCalledWith("project-1");
    expect(mockFetchLatest).toHaveBeenCalledExactlyOnceWith({
      projectId: "project-1",
      repoType,
      url: "https://github.com/acme/app",
      branch: "main",
      pat: credential.token,
      signal: expect.any(AbortSignal),
    });
    expect(mockFetchLatest.mock.invocationCallOrder[0]).toBeLessThan(
      mockRescanFindings.mock.invocationCallOrder[0]
    );
    // The fetch moves the clone, so it runs under the re-check lock.
    expect(mockAcquireRecheckLock.mock.invocationCallOrder[0]).toBeLessThan(
      mockFetchLatest.mock.invocationCallOrder[0]
    );
  });

  it("fetches the branch the run audited, not the branch set on the project now", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ ...githubRun, branch: "release/2" });

    await POST(makePost(), makeCtx("run-1"));

    expect(mockFetchLatest).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "release/2" })
    );
  });

  it("fetches the project's branch when an old run stored none", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ ...githubRun, branch: null });

    await POST(makePost(), makeCtx("run-1"));

    expect(mockFetchLatest).toHaveBeenCalledWith(expect.objectContaining({ branch: "main" }));
  });

  it("fetches nothing when another re-check holds the lock", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockAcquireRecheckLock.mockResolvedValue(null);

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });

  it("answers 409 and fetches nothing while a run of the project is active", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockActiveRunFindFirst.mockResolvedValue({ id: "run-2" });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/audit/i);
    expect(mockActiveRunFindFirst.mock.calls[0][0].where).toMatchObject({
      projectId: "project-1",
      deletedAt: null,
      project: { userId: "user-1", deletedAt: null },
    });
    expect(mockActiveRunFindFirst.mock.calls[0][0].where.status.in).toContain("REFINING");
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("answers 409 and fetches nothing during a single-domain re-audit", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockReadAuditOneLockStrict.mockResolvedValue({ status: "auditing", domain: "SECURITY", runId: null });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect(mockReadAuditOneLockStrict).toHaveBeenCalledWith("project-1");
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("a failed single-domain re-audit does not block the re-check", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockReadAuditOneLockStrict.mockResolvedValue({ status: "failed", domain: "SECURITY", error: "x" });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
  });

  it.each([
    ["source_disconnected", 409, "source_disconnected"],
    ["installation_suspended", 409, "installation_suspended"],
  ])("a %s source answers a clear error and changes no finding", async (reason, status, code) => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...githubRun,
      project: { ...githubRun.project, repoType: "github_app" },
    });
    mockGetCredentialForProject.mockResolvedValue({ kind: "disconnected", reason });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(code);
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("a project on another user's installation answers a fixed message", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...githubRun,
      project: { ...githubRun.project, repoType: "github_app" },
    });
    mockGetCredentialForProject.mockResolvedValue({
      kind: "disconnected",
      reason: "installation_not_owned",
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({
      error:
        "This project used another user's GitHub App installation. Change its source, then re-check.",
      code: "installation_not_owned",
    });
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  // The credential refuses a repository with the same codes as the access
  // check; each code has its own fixed message here.
  it.each([
    [
      "github_repo_changed",
      "The repository at this GitHub path is not the one this project was created with. Change its source, then re-check.",
    ],
    [
      "github_access_lost",
      "GitHub says the GitHub App can no longer read this repository. Check its access on GitHub, then re-check.",
    ],
  ])("a %s refusal from the credential answers its fixed message and changes no finding", async (reason, error) => {
    mockAuditRunFindFirst.mockResolvedValue({
      ...githubRun,
      project: { ...githubRun.project, repoType: "github_app" },
    });
    mockGetCredentialForProject.mockResolvedValue({ kind: "disconnected", reason });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error, code: reason });
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  // --- GITHUB SOURCE: THE ACCESS CHECK BEFORE THE FETCH ---

  describe("the GitHub access check", () => {
    const githubAppRun = {
      ...githubRun,
      project: { ...githubRun.project, repoType: "github_app" },
    };

    beforeEach(() => {
      mockAuditRunFindFirst.mockResolvedValue(githubAppRun);
      mockGetCredentialForProject.mockResolvedValue({
        kind: "app",
        token: "ghs_secret",
        installationId: BigInt(7),
      });
    });

    it.each([
      [
        "github_access_lost",
        { code: "github_access_lost", status: 409 },
        409,
        { error: "github_access_lost" },
      ],
      [
        "source_disconnected",
        { code: "source_disconnected", status: 409, reason: "REPO_REMOVED" },
        409,
        { error: "source_disconnected", reason: "REPO_REMOVED" },
      ],
      [
        "github_unavailable",
        { code: "github_unavailable", status: 503 },
        503,
        { error: "github_unavailable" },
      ],
    ])("a %s refusal answers it, fetches nothing and changes no finding", async (_code, failure, status, body) => {
      mockCheckProjectGithubAccess.mockResolvedValue({ ok: false, failure });

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(body);
      expect(mockCheckProjectGithubAccess).toHaveBeenCalledExactlyOnceWith("project-1");
      expect(mockGetCredentialForProject).not.toHaveBeenCalled();
      expect(mockFetchLatest).not.toHaveBeenCalled();
      expect(mockRescanFindings).not.toHaveBeenCalled();
      expect(mockFindingUpdateMany).not.toHaveBeenCalled();
      expect(mockStopRenewal).toHaveBeenCalled();
      expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
    });

    it("checks the access under the lock, after the audit guard and before the fetch", async () => {
      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      const checkOrder = mockCheckProjectGithubAccess.mock.invocationCallOrder[0];
      expect(mockAcquireRecheckLock.mock.invocationCallOrder[0]).toBeLessThan(checkOrder);
      expect(mockReadAuditOneLockStrict.mock.invocationCallOrder[0]).toBeLessThan(checkOrder);
      expect(checkOrder).toBeLessThan(mockFetchLatest.mock.invocationCallOrder[0]);
    });

    it("an active audit refuses without a GitHub request", async () => {
      mockActiveRunFindFirst.mockResolvedValue({ id: "run-2" });

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(409);
      expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
    });

    it("a lock lost while the access check waits answers 409 and fetches nothing", async () => {
      mockCheckProjectGithubAccess.mockImplementation(() => {
        setTimeout(() => renewalController.current.abort(new RecheckLockLostError("run-1")), 0);
        return new Promise(() => {});
      });

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("recheck_lock_lost");
      expect(mockFetchLatest).not.toHaveBeenCalled();
      expect(mockRescanFindings).not.toHaveBeenCalled();
      expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
    });

    it("an error of the access check answers 500, fetches nothing and frees the lock", async () => {
      mockCheckProjectGithubAccess.mockRejectedValue(new Error("database is down"));

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(500);
      expect(mockFetchLatest).not.toHaveBeenCalled();
      expect(mockRescanFindings).not.toHaveBeenCalled();
      expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
    });

    it("a filesystem re-check makes no access check", async () => {
      mockAuditRunFindFirst.mockResolvedValue(mockRun);

      const res = await POST(makePost(), makeCtx("run-1"));

      expect(res.status).toBe(200);
      expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
    });
  });

  it("a missing GitHub token answers a clear error and changes no finding", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockGetCredentialForProject.mockRejectedValue(new MissingPatError("project-1"));

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/GitHub token/);
    expect(body.errors).toEqual({ code: "github_token_missing" });
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  it("a clone that retention removed answers an error that says to run an audit", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockFetchLatest.mockRejectedValue(new CloneMissingError());

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/run an audit/i);
    expect(body.errors).toEqual({ code: "clone_missing" });
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  // The branch and the access to GitHub are fine: the text must not blame them.
  it("an old clone that cannot be rebuilt answers 503 and checks nothing", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockFetchLatest.mockRejectedValue(
      new CloneRebuildError({ cause: new Error("ENOSPC /data/repos/.project-1.tmp-x") })
    );

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe("clone_rebuild_failed");
    expect(body.error).toMatch(/rebuild/);
    expect(JSON.stringify(body)).not.toContain("/data/repos");
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("a failed fetch names the branch, hides the token and changes no finding", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ ...githubRun, branch: "fix/auth" });
    mockFetchLatest.mockRejectedValue(
      new Error("fatal: https://x-access-token:ghp_secret@github.com/acme/app not found")
    );

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(400);
    const text = JSON.stringify(await res.json());
    expect(text).toContain("fix/auth");
    expect(text).toContain("source_fetch_failed");
    expect(text).not.toContain("ghp_secret");
    expect(text).not.toContain("x-access-token");
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  // --- THE LOCKS AROUND THE FETCH ---

  it("answers 503 and fetches nothing when it cannot tell if a re-audit is active", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockReadAuditOneLockStrict.mockRejectedValue(
      new AuditOneLockUnreadableError("project-1", new Error("redis down"))
    );

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe("audit_state_unknown");
    expect(body.error).not.toContain("redis down");
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("answers 503 and fetches nothing when the re-check lock could not be taken", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockAcquireRecheckLock.mockResolvedValue({ token: "lock-token", expiresAt: null });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("recheck_lock_unavailable");
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
  });

  it("a filesystem re-check still runs when the lock failed open", async () => {
    mockAcquireRecheckLock.mockResolvedValue({ token: "lock-token", expiresAt: null });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
  });

  it("renews the lock from before the fetch until after the verdicts are stored", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockStartRecheckLockRenewal).toHaveBeenCalledExactlyOnceWith("run-1", heldLease);
    expect(mockStartRecheckLockRenewal.mock.invocationCallOrder[0]).toBeLessThan(
      mockFetchLatest.mock.invocationCallOrder[0]
    );
    expect(mockStopRenewal.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockTransaction.mock.invocationCallOrder[0]
    );
    expect(mockRescanFindings.mock.calls[0][2]).toMatchObject({
      signal: expect.any(AbortSignal),
    });
  });

  it("a lock lost during the fetch stops the re-check and changes no finding", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockFetchLatest.mockImplementation(async () => {
      const lost = new RecheckLockLostError("run-1");
      renewalController.current.abort(lost);
      throw lost;
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("recheck_lock_lost");
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockStopRenewal).toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it.each([
    ["GitHub", githubRun],
    ["filesystem", mockRun],
  ])("a lock lost before the check of a %s project sends no prompt", async (_source, run) => {
    mockAuditRunFindFirst.mockResolvedValue(run);
    mockAssertHeld.mockRejectedValueOnce(new RecheckLockLostError("run-1"));

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  it("a lock lost during the check stores no verdict", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockRescanFindings.mockImplementation(async () => {
      mockAssertHeld.mockRejectedValue(new RecheckLockLostError("run-1"));
      return {
        results: [{ findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Fixed" }],
        droppedDueToBudget: 0,
        costUsd: "0",
      };
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("recheck_lock_lost");
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  // Redis can go away between the lock checks and the fetch: the GitHub App token
  // comes from a Redis cache on a connection that queues commands.
  it("a lock lost while the credential lookup hangs answers 409 and fetches nothing", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockGetCredentialForProject.mockImplementation(() => {
      setTimeout(() => renewalController.current.abort(new RecheckLockLostError("run-1")), 0);
      return new Promise(() => {});
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("recheck_lock_lost");
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("a lock lost while the check hangs answers 409 and stores no verdict", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockRescanFindings.mockImplementation(() => {
      setTimeout(() => renewalController.current.abort(new RecheckLockLostError("run-1")), 0);
      return new Promise(() => {});
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("recheck_lock_lost");
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("a lock lost while the verdicts are stored rolls them back", async () => {
    mockAuditRunFindFirst.mockResolvedValue(githubRun);
    mockFindingUpdateMany.mockImplementation(async () => {
      renewalController.current.abort(new RecheckLockLostError("run-1"));
      return { count: 1 };
    });
    const committed = vi.fn();
    mockTransaction.mockImplementation(
      async (callback: (client: MockTransactionClient) => Promise<unknown>) => {
        const result = await callback({
          finding: {
            updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
            groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
          },
        });
        committed();
        return result;
      }
    );

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(mockFindingUpdateMany).toHaveBeenCalled();
    expect(committed).not.toHaveBeenCalled();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("recheck_lock_lost");
  });

  it.each(["run", "audit-one"])("preserves another branch's filesystem copy for a reserved %s", async (kind) => {
    mockAuditRunFindFirst.mockResolvedValue({ ...mockRun, branch: "fix/ui" });
    if (kind === "run") mockActiveRunFindFirst.mockResolvedValue({ id: "run-2" });
    else mockReadAuditOneLockStrict.mockResolvedValue({ status: "auditing", runId: "run-2" });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(409);
    expect(acquireLock).toHaveBeenCalledBefore(mockActiveRunFindFirst);
    expect(mockActiveRunFindFirst.mock.calls[0][0].where.status.in).toContain("AWAITING_CHECKLIST_APPROVAL");
    expect(mockMaterializeFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(releaseProject).toHaveBeenCalledOnce();
  });

  // --- THE BRANCH OF THE RUN ---

  it("refreshes the working copy at the branch of the run, not the project's", async () => {
    mockIsGitWorkingCopy.mockResolvedValue(true);
    mockAuditRunFindFirst.mockResolvedValue({
      ...mockRun,
      branch: "release/2",
      project: { ...mockRun.project, branch: "develop" },
    });

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(200);
    expect(mockMaterializeFsWorkingCopy).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "release/2" }), { signal: expect.any(AbortSignal) }
    );
    expect((await res.json()).notice).toContain('branch "release/2"');
  });

  it.each([
    [
      "GitHub",
      () => {
        mockAuditRunFindFirst.mockResolvedValue({ ...githubRun, branch: "fix/auth" });
        mockFetchLatest.mockRejectedValue(new RemoteBranchNotFoundError("fix/auth"));
      },
    ],
    [
      "filesystem",
      () => {
        mockAuditRunFindFirst.mockResolvedValue({ ...mockRun, branch: "fix/auth" });
        mockMaterializeFsWorkingCopy.mockRejectedValue(
          new FsWorkingCopyError(
            "branch_not_found",
            'branch "fix/auth" does not exist in /tmp/test-repo'
          )
        );
      },
    ],
  ])("a deleted branch of a %s project answers a clear error and changes no finding", async (_source, arrange) => {
    arrange();

    const res = await POST(makePost(), makeCtx("run-1"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Branch "fix/auth" no longer exists. Run an audit on "main".');
    expect(body.errors).toEqual({ code: "branch_not_found" });
    expect(mockRescanFindings).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockReleaseRecheckLock).toHaveBeenCalledWith("run-1", "lock-token");
  });

  it("acquires the lock only after early validations (no lock on a 0-finding run)", async () => {
    mockFindingFindMany.mockResolvedValue([]);

    const res = await POST(makePost(), makeCtx("run-1"));
    expect(res.status).toBe(400);
    expect(mockAcquireRecheckLock).not.toHaveBeenCalled();
  });
});

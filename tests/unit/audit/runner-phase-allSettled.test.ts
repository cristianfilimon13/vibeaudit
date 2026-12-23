import { beforeEach, describe, it, expect, vi } from "vitest";
import type { AuditDomain } from "@/generated/prisma";

// runner.ts pulls in a large dependency graph at import time; mock the heavy
// leaf modules so we can import the two pure helpers under test.
vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

// The rejection cases below walk one whole phase. The database keeps the results
// in memory, and `beforeWrite` lets a case refuse the write of one domain.
interface StoredResult {
  id: string;
  auditPrompt: { domain: AuditDomain };
}

const db = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  results: [] as unknown[],
  beforeWrite: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const results = () => db.results as StoredResult[];
  const updateRun = async ({ data }: { data: object }) => {
    Object.assign(db.run, data);
    return { count: 1 };
  };
  const prisma = {
    auditRun: {
      findUnique: async () => ({ ...db.run, results: results() }),
      update: updateRun,
      updateMany: updateRun,
    },
    auditPrompt: {
      findMany: async () =>
        ["SECURITY", "TESTING", "DEVOPS"].map((domain) => ({
          id: domain,
          domain,
          content: `Audit ${domain}`,
          version: 1,
          promptConfigs: [],
        })),
    },
    auditResult: {
      findMany: async () => results(),
      findFirst: async () => null,
      create: async ({ data }: { data: { auditPromptId: AuditDomain } }) => {
        db.beforeWrite(data.auditPromptId);
        const row = {
          grade: null,
          gradeRefined: null,
          findingsCompleteAt: null,
          ...data,
          id: `result-${data.auditPromptId}`,
          createdAt: new Date(),
          auditPrompt: { domain: data.auditPromptId },
        };
        results().push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: object }) =>
        Object.assign(results().find(({ id }) => id === where.id) ?? {}, data),
    },
    finding: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    acceptedRisk: { findMany: async () => [] },
    $transaction: async (operation: (tx: unknown) => Promise<unknown>) => operation(prisma),
  };
  return { prisma };
});

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ AUDIT_GRAPH_INDEXING_ENABLED: false }),
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ get: async () => null, set: async () => "OK" }),
}));
vi.mock("@/lib/repo/git-head", () => ({ readRepoRootHeadSha: async () => "sha-current" }));
vi.mock("@/lib/github/repo-manager", () => ({ resolveLocalPath: () => process.cwd() }));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => {} }));
vi.mock("@/lib/github/fetch-project", () => ({ fetchLatestForProject: async () => {} }));
vi.mock("@/lib/usage/record", () => ({ recordUsage: vi.fn() }));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: async () => ({
    engine: "claude_api",
    backend: "claude_api",
    source: "auto",
  }),
}));
vi.mock("@/lib/audit/anthropic-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/anthropic-key")>()),
  resolveClaudeKeyForRun: async () => ({ source: "byok", apiKey: "sk-test" }),
}));
vi.mock("@/lib/audit/context-builder", () => ({
  buildContext: async () => "## context",
  createContextSession: () => ({}),
}));
vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: async () => ({ findings: [], diagnostics: [], results: [] }),
  renderStaticAnalyzerEvidence: () => "",
  findingsForDomain: () => [],
  persistStaticFindingsForResult: async () => 0,
}));
vi.mock("@/lib/audit/claude-client", () => ({
  sendPrompt: async () => ({
    content: "# Report\n\n## Coverage",
    tokensUsed: 10,
    durationMs: 5,
    inputTokens: 5,
    outputTokens: 5,
    model: "claude-sonnet-5",
  }),
}));

import Anthropic from "@anthropic-ai/sdk";
import { AnswerIntegrityError, type IntegrityReason } from "@/lib/audit/answer-integrity";
import { KeyInvalidError } from "@/lib/audit/anthropic-key";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import {
  runAudit,
  runDomainsInParallel,
  isFatalDomainError,
} from "@/lib/audit/runner";
import { log } from "@/lib/logger";

describe("runDomainsInParallel", () => {
  it("lets siblings finish when one domain throws (allSettled, not all)", async () => {
    const completed: number[] = [];
    const results = await runDomainsInParallel([1, 2, 3], async (n) => {
      if (n === 2) throw new Error("parse failed");
      completed.push(n);
    });

    expect(completed.sort()).toEqual([1, 3]);
    expect(results).toHaveLength(3);
    expect(results[1].status).toBe("rejected");
    expect(results[0].status).toBe("fulfilled");
    expect(results[2].status).toBe("fulfilled");
  });

  it("aborts the shared signal when a task calls ctx.abort()", async () => {
    let siblingSawAbort = false;

    await runDomainsInParallel([1, 2], async (n, ctx) => {
      if (n === 1) {
        ctx.abort();
        return;
      }
      // Sibling: give the abort a microtask to propagate, then observe it.
      await Promise.resolve();
      siblingSawAbort = ctx.signal.aborted;
    });

    expect(siblingSawAbort).toBe(true);
  });

  it("each task receives the same shared signal", async () => {
    const signals = new Set<AbortSignal>();
    await runDomainsInParallel([1, 2, 3], async (_n, ctx) => {
      signals.add(ctx.signal);
    });
    expect(signals.size).toBe(1);
  });
});

describe("isFatalDomainError", () => {
  it("treats KeyInvalidError as fatal", () => {
    expect(isFatalDomainError(new KeyInvalidError(401))).toBe(true);
  });

  it("treats an auth-class SDK error as fatal", () => {
    expect(
      isFatalDomainError(
        new Anthropic.AuthenticationError(401, { type: "error" }, "no", undefined)
      )
    ).toBe(true);
  });

  it("treats a 529 overloaded error as fatal", () => {
    expect(
      isFatalDomainError(
        new Anthropic.APIError(529, { type: "error" }, "overloaded", undefined)
      )
    ).toBe(true);
  });

  it("treats a parse error / rate-limit as NOT fatal", () => {
    expect(isFatalDomainError(new Error("parse failed"))).toBe(false);
    expect(
      isFatalDomainError(
        new Anthropic.RateLimitError(429, { type: "error" }, "slow", undefined)
      )
    ).toBe(false);
  });

  it.each<IntegrityReason>([
    "answer_interrupted",
    "answer_refused",
    "no_report",
    "end_not_proven",
    "findings_lost",
  ])("treats an answer rejected with %s as NOT fatal: the siblings go on", (reason) => {
    expect(isFatalDomainError(new AnswerIntegrityError(reason, { state: "unknown" }, null))).toBe(false);
  });
});

describe("a domain operation rejected in a parallel phase", () => {
  const REJECTED = "[AuditRunner] Domain operation rejected";

  function rejectionLogs() {
    return vi.mocked(log.error).mock.calls.filter(([message]) => message === REJECTED);
  }

  function storedDomains() {
    return (db.results as StoredResult[]).map((row) => row.auditPrompt.domain);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    db.beforeWrite.mockReset();
    db.results = [];
    db.run = {
      id: "run-1",
      status: "PENDING",
      branch: "main",
      headSha: null,
      retryCount: 0,
      keySource: "byok",
      engine: "claude_api",
      project: {
        id: "project-1",
        name: "Project",
        repoType: "filesystem",
        branch: "main",
        userId: "user-1",
        useByok: true,
        config: {
          auditPhases: {
            phases: [["SECURITY", "TESTING"], ["DEVOPS"]],
            detectedAt: "2026-12-01T00:00:00.000Z",
          },
        },
      },
    };
  });

  it("names the domain in the log and leaves it without a result", async () => {
    // The result and the failure placeholder are both refused.
    db.beforeWrite.mockImplementation((domain) => {
      if (domain === "TESTING") throw new Error("database refused the write");
    });

    await runAudit("run-1", { signal: new AbortController().signal });

    expect(rejectionLogs()).toEqual([
      [REJECTED, { auditRunId: "run-1", domain: "TESTING", error: "database refused the write" }],
    ]);
    expect(storedDomains()).toEqual(["SECURITY", "DEVOPS"]);
    expect(db.run).toMatchObject({
      status: "PARSING",
      overallGradeRefined: null,
      errorMessage: "2/3 domains completed successfully",
    });
  });

  // Controls: a cancel is not a failure of the domain.
  it("does not log a rejection that follows a cancel of the run", async () => {
    const controller = new AbortController();
    let writes = 0;
    db.beforeWrite.mockImplementation((domain) => {
      if (domain !== "TESTING") return;
      writes += 1;
      // The run is canceled while the failure placeholder is on its way.
      if (writes === 2) controller.abort();
      throw new Error("database refused the write");
    });

    await runAudit("run-1", { signal: controller.signal });

    expect(writes).toBe(2);
    expect(rejectionLogs()).toEqual([]);
    expect(storedDomains()).not.toContain("DEVOPS");
  });

  it("does not log a rejection that is the cancel error itself", async () => {
    let writes = 0;
    db.beforeWrite.mockImplementation((domain) => {
      if (domain !== "TESTING") return;
      writes += 1;
      throw writes === 1 ? new Error("database refused the write") : new AuditCanceledError();
    });

    await runAudit("run-1", { signal: new AbortController().signal });

    expect(writes).toBe(2);
    expect(rejectionLogs()).toEqual([]);
  });
});

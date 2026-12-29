import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuleContext } from "@/lib/audit/refinement";

const mockFindUnique = vi.hoisted(() => vi.fn());
const mockUpdateMany = vi.hoisted(() => vi.fn());
const mockResolveBackend = vi.hoisted(() => vi.fn());
const mockResolveKey = vi.hoisted(() => vi.fn());
const mockRunPipeline = vi.hoisted(() => vi.fn());
const mockPersist = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
    },
  },
}));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveBackend(...args),
}));
vi.mock("@/lib/audit/anthropic-key", () => ({
  // Refinement resolves the payer from the run's keySource.
  resolveClaudeKeyForRun: (...args: unknown[]) => mockResolveKey(...args),
}));
vi.mock("@/lib/audit/refinement/pipeline", () => ({
  runPipeline: (...args: unknown[]) => mockRunPipeline(...args),
}));
vi.mock("@/lib/audit/refinement/persistence", () => ({
  persistRefinement: (...args: unknown[]) => mockPersist(...args),
}));

// The cancel watcher owns a DB poller; the tests hand out a signal they control.
const cancellation = vi.hoisted(() => ({
  controller: new AbortController(),
  watch: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: (...args: unknown[]) => cancellation.watch(...args),
}));

import { AuditCanceledError } from "@/lib/audit/cancellation";
import { refineAuditRun } from "@/lib/audit/refinement";

beforeEach(() => {
  cancellation.controller = new AbortController();
  cancellation.watch.mockImplementation(async () => ({
    signal: cancellation.controller.signal,
    stop: cancellation.stop,
  }));
});

function buildRun(
  overrides: {
    engine?: string;
    useByok?: boolean;
    keySource?: string;
    repoType?: string;
    repoPath?: string;
    status?: string;
  } = {}
) {
  return {
    id: "run-1",
    projectId: "project-1",
    status: overrides.status ?? "REFINING",
    branch: "main",
    engine: overrides.engine ?? "claude_api",
    // keySource is the run's immutable payer authority.
    keySource: overrides.keySource ?? (overrides.useByok ? "byok" : "managed"),
    project: {
      id: "project-1",
      userId: "user-1",
      useByok: overrides.useByok ?? false,
      repoType: overrides.repoType ?? "filesystem",
      repoPath: overrides.repoPath ?? "/tmp/repo",
      lastIndexedSha: "abc123",
    },
    refinementRun: null,
    results: [],
  };
}

describe("refineAuditRun — BYOK key threading", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveBackend.mockResolvedValue({ engine: "claude_api" });
    mockRunPipeline.mockImplementation(async (_rules: unknown, ctx: RuleContext) => ({
      context: ctx,
      outcomes: [],
    }));
    mockPersist.mockResolvedValue(undefined);
  });

  it("BYOK run: passes allowMissingApiKey and threads the BYOK key into the context", async () => {
    mockFindUnique.mockResolvedValue(buildRun({ useByok: true }));
    mockResolveKey.mockResolvedValue({ source: "byok", apiKey: "sk-test" });

    await refineAuditRun("run-1");

    expect(mockResolveBackend).toHaveBeenCalledWith("claude_api", {
      allowMissingApiKey: true,
    });
    expect(mockResolveKey).toHaveBeenCalledTimes(1);
    const ctx = mockRunPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.keySource).toBe("byok");
    expect(ctx.apiKey).toBe("sk-test");
  });

  it("charges the scoped API review to its authorized payer, leaving the CLI run alone", async () => {
    const run = buildRun({ engine: "codex_cli", keySource: "managed", status: "COMPLETED" });
    mockFindUnique.mockResolvedValue(run);
    mockResolveKey.mockResolvedValue({ source: "byok", apiKey: "user-key" });
    await refineAuditRun("run-1", {
      scopeAuditResultId: "result-1",
      selection: { engine: "claude_api", engineModel: null, keySource: "byok" },
    });
    expect(mockResolveKey).toHaveBeenCalledWith(expect.objectContaining({ keySource: "byok" }));
    expect(mockRunPipeline.mock.calls[0][1]).toMatchObject({
      engine: "claude_api", keySource: "byok", apiKey: "user-key",
    });
    expect(run.keySource).toBe("managed");
  });

  it("managed run: allowMissingApiKey false, keySource managed, no apiKey", async () => {
    mockFindUnique.mockResolvedValue(buildRun({ useByok: false }));
    mockResolveKey.mockResolvedValue({ source: "managed" });

    await refineAuditRun("run-1");

    expect(mockResolveBackend).toHaveBeenCalledWith("claude_api", {
      allowMissingApiKey: false,
    });
    const ctx = mockRunPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.keySource).toBe("managed");
    expect(ctx.apiKey).toBeUndefined();
  });

  it("BYOK key failure: does not throw, threads byok with no apiKey (reviewer will skip)", async () => {
    mockFindUnique.mockResolvedValue(buildRun({ useByok: true }));
    mockResolveKey.mockRejectedValue(new Error("BYOK key marked invalid"));

    // refineAuditRun must NOT throw — refinement degrades, audit run still completes.
    await expect(refineAuditRun("run-1")).resolves.toBeTruthy();

    // Backend still resolves (allowMissingApiKey) and the context carries the
    // degraded sentinel: keySource "byok" with NO apiKey.
    expect(mockResolveBackend).toHaveBeenCalledWith("claude_api", {
      allowMissingApiKey: true,
    });
    const ctx = mockRunPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.keySource).toBe("byok");
    expect(ctx.apiKey).toBeUndefined();
  });

  it("CLI run: does not resolve a key, defaults to managed", async () => {
    mockFindUnique.mockResolvedValue(buildRun({ engine: "claude_cli", useByok: true }));
    mockResolveBackend.mockResolvedValue({ engine: "claude_cli" });

    await refineAuditRun("run-1");

    expect(mockResolveKey).not.toHaveBeenCalled();
    const ctx = mockRunPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.keySource).toBe("managed");
  });
});

describe("refineAuditRun — evidence reads the run's working copy", () => {
  const cloneBase = resolve("/tmp/refine-clone-base");
  let previousCloneBase: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    previousCloneBase = process.env.CLONE_BASE_DIR;
    process.env.CLONE_BASE_DIR = cloneBase;
    mockResolveBackend.mockResolvedValue({ engine: "claude_cli" });
    mockRunPipeline.mockImplementation(async (_rules: unknown, ctx: RuleContext) => ({
      context: ctx,
      outcomes: [],
    }));
    mockPersist.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (previousCloneBase === undefined) delete process.env.CLONE_BASE_DIR;
    else process.env.CLONE_BASE_DIR = previousCloneBase;
  });

  it("filesystem project: the rules read the working copy, not the host source", async () => {
    mockFindUnique.mockResolvedValue(
      buildRun({ engine: "claude_cli", repoType: "filesystem", repoPath: "/host/source" })
    );

    await refineAuditRun("run-1");

    const ctx = mockRunPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.repoPath).toBe(join(cloneBase, "fs", "project-1"));
  });

  it("GitHub project: the rules read the managed clone, not the repo URL", async () => {
    mockFindUnique.mockResolvedValue(
      buildRun({
        engine: "claude_cli",
        repoType: "github_app",
        repoPath: "https://github.com/acme/widgets",
      })
    );

    await refineAuditRun("run-1");

    const ctx = mockRunPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.repoPath).toBe(join(cloneBase, "project-1"));
  });
});

describe("refineAuditRun — cancel signal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveBackend.mockResolvedValue({ engine: "claude_cli" });
    mockUpdateMany.mockResolvedValue({ count: 1 });
    mockRunPipeline.mockImplementation(async (_rules: unknown, ctx: RuleContext) => ({
      context: ctx,
      outcomes: [],
    }));
    mockPersist.mockResolvedValue(undefined);
  });

  it("watches the run itself when no signal is given and the run is not COMPLETED", async () => {
    mockFindUnique.mockResolvedValue(buildRun({ engine: "claude_cli", status: "REFINING" }));

    await refineAuditRun("run-1");

    expect(cancellation.watch).toHaveBeenCalledExactlyOnceWith("run-1");
    const ctx = mockRunPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.signal).toBe(cancellation.controller.signal);
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });

  it("uses the caller's signal and creates no watcher", async () => {
    mockFindUnique.mockResolvedValue(buildRun({ engine: "claude_cli", status: "REFINING" }));
    const controller = new AbortController();

    await refineAuditRun("run-1", { signal: controller.signal });

    expect(cancellation.watch).not.toHaveBeenCalled();
    const ctx = mockRunPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.signal).toBe(controller.signal);
  });

  it("creates no watcher on a COMPLETED run", async () => {
    mockFindUnique.mockResolvedValue(buildRun({ engine: "claude_cli", status: "COMPLETED" }));

    await refineAuditRun("run-1");

    expect(cancellation.watch).not.toHaveBeenCalled();
    const ctx = mockRunPipeline.mock.calls[0][1] as RuleContext;
    expect(ctx.signal).toBeUndefined();
  });

  it("throws a cancel on instead of persisting a FAILED refinement", async () => {
    mockFindUnique.mockResolvedValue(buildRun({ engine: "claude_cli", status: "REFINING" }));
    mockRunPipeline.mockImplementation(async () => {
      cancellation.controller.abort();
      throw new Error("Request was aborted.");
    });

    await expect(refineAuditRun("run-1")).rejects.toBeInstanceOf(AuditCanceledError);

    expect(mockPersist).not.toHaveBeenCalled();
    expect(cancellation.stop).toHaveBeenCalledTimes(1);
  });
});

import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

const mockSendPrompt = vi.hoisted(() => vi.fn());
const mockSendPromptViaCli = vi.hoisted(() => vi.fn());
const mockSendPromptViaCodexCli = vi.hoisted(() => vi.fn());
const mockRecordUsage = vi.hoisted(() => vi.fn());
const mockFindingUpdate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => {
  const tx = { finding: { updateMany: mockFindingUpdate, groupBy: async () => [] } };
  return { prisma: { $transaction: (write: (client: typeof tx) => unknown) => write(tx) } };
});
const mockReadFile = vi.hoisted(() => vi.fn());
const mockStat = vi.hoisted(() => vi.fn());
const mockRealpath = vi.hoisted(() => vi.fn());
const mockReaddir = vi.hoisted(() => vi.fn());
const mockLstat = vi.hoisted(() => vi.fn());
const mockOpen = vi.hoisted(() => vi.fn());
// /proc as on Linux: it names the file of the last open. On macOS the open
// itself refuses links and the check never reads /proc. The real-repository
// suite uses the real call.
const mockReadlink = vi.hoisted(() =>
  vi.fn<(path: string) => Promise<string>>(async () => String(mockOpen.mock.lastCall?.[0]))
);

// A file handle over `content`, for the suites whose file system is mocked.
function fakeHandle(content: string) {
  const bytes = Buffer.from(content);
  return {
    stat: async () => ({ isFile: () => true, size: bytes.length }),
    read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
      bytesRead: bytes.copy(buffer, offset, position, position + length),
      buffer,
    }),
    close: async () => undefined,
  };
}

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi.fn(async () => ({
    engine: process.env.AUDIT_USE_CLI === "true" ? "claude_cli" : "claude_api",
  })),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: vi.fn(() => "claude-sonnet-4-6"),
}));

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: vi.fn(async (systemPrompt: string, userPrompt: string, opts: {
    apiModel: string;
    engine?: string;
    repoPath?: string;
    apiTimeoutMs?: number;
    cliTimeoutMs?: number;
    cliMaxTurns?: number;
  }) => {
    if (opts.engine === "claude_cli") {
      const response = await mockSendPromptViaCli(systemPrompt, userPrompt, opts.repoPath, {
        timeoutMs: opts.cliTimeoutMs,
        maxTurns: opts.cliMaxTurns,
      });
      return { response, viaCli: true };
    }

    if (opts.engine === "codex_cli") {
      const response = await mockSendPromptViaCodexCli(systemPrompt, userPrompt, opts.repoPath, {
        timeoutMs: opts.cliTimeoutMs,
      });
      return { response, viaCli: true };
    }

    const response = await mockSendPrompt(systemPrompt, userPrompt, {
      timeoutMs: opts.apiTimeoutMs,
      model: opts.apiModel,
    });
    return { response, viaCli: false };
  }),
}));

vi.mock("@/lib/usage/record", () => ({
  recordUsage: mockRecordUsage,
}));

// The OpenRouter price after a paid batch reads the pricing cache; no test here
// may reach a real Redis.
const mockRedisGet = vi.hoisted(() => vi.fn());
const mockRedisSet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ get: mockRedisGet, set: mockRedisSet }),
}));

// validateEnv() would throw here (no DATABASE_URL/AUTH_SECRET in unit env); stub
// just the budget read the rescan cap needs. Calls below omit budgetUsd, so the
// cap defaults to this value — large enough that these small fixtures never trip it.
// The call cap is its default, 50 calls.
vi.mock("@/lib/env", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/env")>()),
  validateEnv: () => ({
    AUDIT_RECONCILE_RESCAN_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_RESCAN_MAX_CALLS: 50,
  }),
}));

// The code graph is read from the project's store, never from the repository.
const mockQueryGraphStore = vi.hoisted(() => vi.fn());
const FakeGraphDbNotFoundError = vi.hoisted(
  () =>
    class GraphDbNotFoundError extends Error {
      constructor(message = "not found") {
        super(message);
        this.name = "GraphDbNotFoundError";
      }
    }
);
vi.mock("@/lib/audit/graph/query", () => ({
  queryGraphStore: mockQueryGraphStore,
  GraphDbNotFoundError: FakeGraphDbNotFoundError,
}));

vi.mock("fs/promises", () => ({
  default: {
    readFile: mockReadFile,
    stat: mockStat,
    lstat: mockLstat,
    realpath: mockRealpath,
    readdir: mockReaddir,
    open: mockOpen,
    readlink: mockReadlink,
  },
  readFile: mockReadFile,
  stat: mockStat,
  lstat: mockLstat,
  realpath: mockRealpath,
  readdir: mockReaddir,
  open: mockOpen,
  readlink: mockReadlink,
}));

// The repository resolver of ADR-11, unchanged: a test can see which reads go through it.
vi.mock("@/lib/audit/tools/contained-path", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/audit/tools/contained-path")>();
  return { ...actual, resolveContainedPath: vi.fn(actual.resolveContainedPath) };
});

import { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { resolveContainedPath } from "@/lib/audit/tools/contained-path";
import {
  parseRescanResponse,
  buildFindingContext,
  rescanFindings,
  verifyFixedVerdicts,
} from "@/lib/audit/rescan";
import type { FindingForRescan } from "@/lib/audit/rescan";
import { parseAuditResult } from "@/lib/audit/parser";
import { applyVerificationResults } from "@/lib/findings/bulk-actions";
import { log } from "@/lib/logger";
import { FALLBACK_MODEL, estimateCost } from "@/lib/usage/pricing";

// --- parseRescanResponse ---

// The real-repository suites put the host file system behind these mocks. Each
// one hands the mocks back with their own default after it, so a later suite
// never reads the host by accident.
function resetFileSystemMocks() {
  for (const mock of [
    mockReadFile,
    mockStat,
    mockLstat,
    mockRealpath,
    mockReaddir,
    mockOpen,
    mockReadlink,
  ]) {
    mock.mockReset();
  }
}

describe("parseRescanResponse", () => {
  const evidence = { file: "src/test.ts", line: 42, quote: "const safe = sanitize(x);" };

  it("parses valid JSON response", () => {
    const content = JSON.stringify({
      results: [
        {
          findingId: "f1",
          verdict: "FIXED",
          confidence: "HIGH",
          reasoning: "Code removed",
          evidence,
        },
      ],
    });

    const results = parseRescanResponse(content);
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      findingId: "f1",
      verdict: "FIXED",
      confidence: "HIGH",
      reasoning: "Code removed",
      evidence,
    });
  });

  it("strips code fences from response", () => {
    const content = '```json\n{"results":[{"findingId":"f1","verdict":"STILL_PRESENT","confidence":"MEDIUM","reasoning":"Still there"}]}\n```';

    const results = parseRescanResponse(content);
    expect(results).toHaveLength(1);
    expect(results[0].verdict).toBe("STILL_PRESENT");
  });

  it("strips code fences without language tag", () => {
    const content = '```\n{"results":[{"findingId":"f1","verdict":"FIXED","confidence":"LOW","reasoning":"ok","evidence":{"file":"src/a.ts","quote":"x"}}]}\n```';

    const results = parseRescanResponse(content);
    expect(results[0].verdict).toBe("FIXED");
    expect(results[0].confidence).toBe("LOW");
  });

  it("handles multiple results", () => {
    const content = JSON.stringify({
      results: [
        { findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Fixed", evidence },
        { findingId: "f2", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "Nope" },
        { findingId: "f3", verdict: "PARTIALLY_FIXED", confidence: "MEDIUM", reasoning: "Half" },
      ],
    });

    const results = parseRescanResponse(content);
    expect(results).toHaveLength(3);
    expect(results.map((r) => r.verdict)).toEqual(["FIXED", "STILL_PRESENT", "PARTIALLY_FIXED"]);
  });

  it("defaults invalid verdict to STILL_PRESENT", () => {
    const content = JSON.stringify({
      results: [{ findingId: "f1", verdict: "UNKNOWN", confidence: "HIGH", reasoning: "x" }],
    });

    const results = parseRescanResponse(content);
    expect(results[0].verdict).toBe("STILL_PRESENT");
  });

  it("defaults invalid confidence to MEDIUM", () => {
    const content = JSON.stringify({
      results: [{ findingId: "f1", verdict: "FIXED", confidence: "SUPER_HIGH", reasoning: "x", evidence }],
    });

    const results = parseRescanResponse(content);
    expect(results[0].confidence).toBe("MEDIUM");
  });

  it("handles missing fields with defaults", () => {
    const content = JSON.stringify({
      results: [{}],
    });

    const results = parseRescanResponse(content);
    expect(results[0]).toEqual({
      findingId: "",
      verdict: "STILL_PRESENT",
      confidence: "MEDIUM",
      reasoning: "",
      evidence: null,
    });
  });

  it("extracts JSON from CLI conversational output", () => {
    const content = `I'll analyze the findings now.

Here is my assessment:

{"results":[{"findingId":"f1","verdict":"FIXED","confidence":"HIGH","reasoning":"The issue was resolved","evidence":{"file":"src/a.ts","line":3,"quote":"escaped"}}]}

Let me know if you need anything else.`;

    const results = parseRescanResponse(content);
    expect(results).toHaveLength(1);
    expect(results[0].verdict).toBe("FIXED");
  });

  // --- Evidence gating: FIXED requires cited evidence ---

  it("downgrades a FIXED verdict with no evidence to STILL_PRESENT", () => {
    const content = JSON.stringify({
      results: [{ findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Looks fixed" }],
    });

    const results = parseRescanResponse(content);
    expect(results[0].verdict).toBe("STILL_PRESENT");
    expect(results[0].confidence).toBe("LOW");
    expect(results[0].reasoning).toContain("downgraded: no cited evidence");
    expect(results[0].evidence).toBeNull();
  });

  it("preserves a FIXED verdict that carries cited evidence", () => {
    const content = JSON.stringify({
      results: [{ findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Fixed", evidence }],
    });

    const results = parseRescanResponse(content);
    expect(results[0].verdict).toBe("FIXED");
    expect(results[0].evidence).toEqual(evidence);
  });

  it("preserves FIXED for a removed file (quote: file removed)", () => {
    const content = JSON.stringify({
      results: [
        {
          findingId: "f1",
          verdict: "FIXED",
          confidence: "HIGH",
          reasoning: "File deleted",
          evidence: { file: "src/gone.ts", quote: "file removed" },
        },
      ],
    });

    const results = parseRescanResponse(content);
    expect(results[0].verdict).toBe("FIXED");
    expect(results[0].evidence).toEqual({ file: "src/gone.ts", quote: "file removed" });
  });

  it("degrades malformed/partial evidence to null without throwing", () => {
    const content = JSON.stringify({
      results: [
        { findingId: "f1", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "x", evidence: "nope" },
        { findingId: "f2", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "y", evidence: {} },
      ],
    });

    const results = parseRescanResponse(content);
    expect(results[0].evidence).toBeNull();
    expect(results[1].evidence).toBeNull();
  });

  it("throws on invalid JSON", () => {
    expect(() => parseRescanResponse("not json")).toThrow();
  });

  it("throws when results array is missing", () => {
    expect(() => parseRescanResponse('{"data": []}')).toThrow("missing 'results' array");
  });

  it("throws when results is not an array", () => {
    expect(() => parseRescanResponse('{"results": "not array"}')).toThrow("missing 'results' array");
  });
});

// --- buildFindingContext ---

describe("buildFindingContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRealpath.mockImplementation(async (p) => String(p));
  });

  it("reads files and formats context", async () => {
    mockStat.mockResolvedValue({ size: 100 } as ReturnType<typeof import("fs").statSync>);
    mockReadFile.mockResolvedValue("const x = 1;");

    const context = await buildFindingContext("/repo", ["src/file.ts"]);

    expect(context).toContain("--- src/file.ts ---");
    expect(context).toContain("const x = 1;");
  });

  it("marks missing files as FILE NOT FOUND", async () => {
    // First call is for repoPath (succeeds), second is for the file (fails)
    mockRealpath.mockResolvedValueOnce("/repo");
    mockRealpath.mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

    const context = await buildFindingContext("/repo", ["missing.ts"]);

    expect(context).toContain("--- missing.ts ---");
    expect(context).toContain("FILE NOT FOUND");
  });

  // Only a path that no longer exists is FILE NOT FOUND: the prompt reads it as a fix.
  it.each(["ENOENT", "ENOTDIR"])("keeps FILE NOT FOUND for a path that no longer exists (%s)", async (code) => {
    mockRealpath.mockResolvedValueOnce("/repo");
    mockRealpath.mockRejectedValueOnce(Object.assign(new Error(code), { code }));

    const context = await buildFindingContext("/repo", ["src/gone.ts"]);

    expect(context).toBe("\n--- src/gone.ts ---\n[FILE NOT FOUND — possibly renamed or deleted]\n");
    expect(log.warn).not.toHaveBeenCalled();
  });

  // The file is still there: a failed read proves nothing about a fix. The log
  // names the file and the code, never the content or the stack.
  it.each([
    ["EACCES", "EACCES"],
    ["EPERM", "EPERM"],
    ["EISDIR", "EISDIR"],
    ["EMFILE", "EMFILE"],
    ["an error with no code", undefined],
  ])("marks a file it cannot read as FILE UNREADABLE (%s)", async (_label, code) => {
    mockStat.mockResolvedValue({ size: 100 } as ReturnType<typeof import("fs").statSync>);
    mockReadFile.mockRejectedValueOnce(
      Object.assign(new Error(`read failed, open '/repo/src/locked.ts'`), code ? { code } : {})
    );

    const context = await buildFindingContext("/repo", ["src/locked.ts"]);

    expect(context).toBe(
      "\n--- src/locked.ts ---\n[FILE UNREADABLE — the file exists but could not be read]\n"
    );
    expect(log.warn).toHaveBeenCalledWith("[Rescan] Could not read file", {
      filePath: "src/locked.ts",
      code,
    });
  });

  it("marks large files as FILE TOO LARGE", async () => {
    mockRealpath.mockImplementation(async (p) => String(p));
    mockStat.mockResolvedValue({ size: 200_000 } as ReturnType<typeof import("fs").statSync>);

    const context = await buildFindingContext("/repo", ["huge.ts"]);

    expect(context).toContain("FILE TOO LARGE");
    expect(context).toContain("200000");
  });

  it("skips paths that escape repo via traversal", async () => {
    // realpath for repo stays the same
    mockRealpath.mockImplementation(async (p) => {
      if (String(p) === "/repo") return "/repo";
      // Traversal: ../../../etc/passwd resolves to /etc/passwd
      return "/etc/passwd";
    });

    const context = await buildFindingContext("/repo", ["../../../etc/passwd"]);

    // Should NOT contain file content — path was skipped
    expect(context).not.toContain("--- ../../../etc/passwd ---");
  });

  it("handles multiple files", async () => {
    mockStat.mockResolvedValue({ size: 50 } as ReturnType<typeof import("fs").statSync>);
    mockReadFile.mockImplementation(async (p) => `content of ${String(p)}`);

    const context = await buildFindingContext("/repo", ["a.ts", "b.ts"]);

    expect(context).toContain("--- a.ts ---");
    expect(context).toContain("--- b.ts ---");
  });
});

// --- A file the re-check cannot read is not a removed file ---

describe("a file the re-check cannot read, on a real repository", () => {
  // The fs mocks of this file delegate to the real module here.
  let base: string;
  let repo: string;
  // Root reads a file whatever its mode, so `chmod 000` blocks nothing there.
  const runsAsRoot = process.getuid?.() === 0;

  const unreadableBlock = (path: string) =>
    `\n--- ${path} ---\n[FILE UNREADABLE — the file exists but could not be read]\n`;
  const notFoundBlock = (path: string) =>
    `\n--- ${path} ---\n[FILE NOT FOUND — possibly renamed or deleted]\n`;
  const finding = (id: string, filePath: string | null): FindingForRescan => ({
    id,
    title: "SQL injection",
    description: "Raw query",
    filePath,
    lineNumber: filePath ? 1 : null,
    codeSnippet: null,
    suggestion: null,
    severity: "HIGH",
    findingRef: id,
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    const realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    mockReadFile.mockImplementation(realFs.readFile);
    mockStat.mockImplementation(realFs.stat);
    mockLstat.mockImplementation(realFs.lstat);
    mockRealpath.mockImplementation(realFs.realpath);
    mockReaddir.mockImplementation(realFs.readdir);
    mockOpen.mockImplementation(realFs.open);
    mockReadlink.mockImplementation((path) => realFs.readlink(path));
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({ results: [] }),
      tokensUsed: 100,
      inputTokens: 80,
      outputTokens: 20,
      model: "claude-sonnet-4-6",
      durationMs: 10,
    });

    base = mkdtempSync(join(tmpdir(), "rescan-unreadable-"));
    repo = join(base, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/db.ts"), "db.raw(input)\n");
  });

  afterEach(() => {
    for (const locked of [join(repo, "src/locked.ts"), join(repo, "sealed")]) {
      if (existsSync(locked)) chmodSync(locked, 0o755);
    }
    rmSync(base, { recursive: true, force: true });
    resetFileSystemMocks();
  });

  it.skipIf(runsAsRoot)("marks a file it cannot read as FILE UNREADABLE, not FILE NOT FOUND", async () => {
    writeFileSync(join(repo, "src/locked.ts"), "db.raw(input)\n");
    chmodSync(join(repo, "src/locked.ts"), 0o000);

    const context = await buildFindingContext(repo, ["src/locked.ts"]);

    expect(context).toBe(unreadableBlock("src/locked.ts"));
    expect(context).not.toContain("FILE NOT FOUND");
    expect(log.warn).toHaveBeenCalledWith("[Rescan] Could not read file", {
      filePath: "src/locked.ts",
      code: "EACCES",
    });
  });

  it.skipIf(runsAsRoot)("marks a file in a directory it cannot enter as FILE UNREADABLE", async () => {
    mkdirSync(join(repo, "sealed"));
    writeFileSync(join(repo, "sealed/db.ts"), "db.raw(input)\n");
    chmodSync(join(repo, "sealed"), 0o000);

    const context = await buildFindingContext(repo, ["sealed/db.ts"]);

    expect(context).toBe(unreadableBlock("sealed/db.ts"));
    expect(context).not.toContain("FILE NOT FOUND");
    expect(log.warn).toHaveBeenCalledWith("[Rescan] Could not read file", {
      filePath: "sealed/db.ts",
      code: "EACCES",
    });
  });

  it.each([
    ["a deleted file (ENOENT)", "src/gone.ts"],
    ["a path under a file (ENOTDIR)", "src/db.ts/inner.ts"],
  ])("keeps FILE NOT FOUND for %s", async (_label, path) => {
    expect(await buildFindingContext(repo, [path])).toBe(notFoundBlock(path));
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.skipIf(runsAsRoot)("sends the model the same FILE UNREADABLE block from the per-run cache", async () => {
    writeFileSync(join(repo, "src/locked.ts"), "db.raw(input)\n");
    chmodSync(join(repo, "src/locked.ts"), 0o000);
    // 11 findings on one file: two batches, the second one served from the cache.
    const findings = Array.from({ length: 11 }, (_, i) => finding(`f${i}`, "src/locked.ts"));

    await rescanFindings(findings, repo, { engine: "claude_api" });

    const direct = await buildFindingContext(repo, ["src/locked.ts"]);
    expect(direct).toBe(unreadableBlock("src/locked.ts"));
    expect(mockSendPrompt).toHaveBeenCalledTimes(2);
    for (const [, userMessage] of mockSendPrompt.mock.calls) {
      expect(userMessage).toContain(`## Current Code Context\n${direct}`);
      expect(userMessage).not.toContain("FILE NOT FOUND");
    }
  });

  it("tells the model that a FILE UNREADABLE file still exists and proves no fix", async () => {
    await rescanFindings([finding("f1", null)], repo, { engine: "claude_api" });

    const lines = String(mockSendPrompt.mock.calls[0][0]).split("\n");
    const rule = lines.findIndex((line) => line.includes("FILE UNREADABLE"));
    expect(rule).toBeGreaterThan(-1);
    expect(lines[rule]).toMatch(/still exists/);
    expect(lines[rule]).toMatch(/STILL_PRESENT/);
    // Next to the FILE NOT FOUND rule, which reads a removed file as a fix.
    expect(lines[rule - 1]).toContain("FILE NOT FOUND");
  });
});

// --- rescanFindings ---

describe("the mocked file system after the real-repository suite", () => {
  it("names the file of the last open again, not the host's link target", async () => {
    mockOpen.mockResolvedValueOnce(fakeHandle(""));
    await mockOpen("/repo/src/after-real-suite.ts", 0);

    await expect(mockReadlink("/proc/self/fd/3")).resolves.toBe("/repo/src/after-real-suite.ts");
  });
});

describe("rescanFindings", () => {
  const makeFinding = (overrides?: Partial<FindingForRescan>): FindingForRescan => ({
    id: "f1",
    title: "Test Finding",
    description: "A test issue",
    filePath: "src/test.ts",
    lineNumber: 42,
    codeSnippet: "const bad = true;",
    suggestion: "Fix it",
    severity: "HIGH",
    findingRef: "H-01",
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Auto-detect now prefers CLI even with ANTHROPIC_API_KEY set; opt into
    // SDK explicitly so these tests exercise the API path they document.
    process.env.AUDIT_USE_CLI = "false";
    process.env.ANTHROPIC_API_KEY = "test-key";

    // Default: API mode with valid response. FIXED carries cited evidence so the
    // evidence-gating in parseRescanResponse keeps it FIXED (uncited FIXED downgrades).
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        results: [{ findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Fixed", evidence: { file: "src/test.ts", line: 42, quote: "fixed" } }],
      }),
      tokensUsed: 500,
      inputTokens: 350,
      outputTokens: 150,
      model: "claude-sonnet-4-6",
      durationMs: 1000,
    });

    // fs mocks for buildFindingContext. The file holds the quote the default
    // FIXED verdict cites, so the citation check keeps it FIXED.
    mockRealpath.mockImplementation(async (p) => String(p));
    mockStat.mockResolvedValue({ size: 50, isFile: () => true });
    mockReadFile.mockResolvedValue("const status = fixed;");
    // The citation check reads the cited file through one handle.
    mockOpen.mockImplementation(async () => fakeHandle("const status = fixed;"));
  });

  it("returns empty array for empty findings", async () => {
    const { results } = await rescanFindings([], "/repo");
    expect(results).toEqual([]);
    expect(mockSendPrompt).not.toHaveBeenCalled();
  });

  it("calls sendPrompt in API mode", async () => {
    process.env.AUDIT_USE_CLI = "false";

    const { results } = await rescanFindings([makeFinding()], "/repo");

    expect(mockSendPrompt).toHaveBeenCalledOnce();
    expect(mockSendPromptViaCli).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(results[0].verdict).toBe("FIXED");
  });

  it("calls sendPromptViaCli in CLI mode", async () => {
    process.env.AUDIT_USE_CLI = "true";

    mockSendPromptViaCli.mockResolvedValue({
      content: JSON.stringify({
        results: [{ findingId: "f1", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "Still there" }],
      }),
      tokensUsed: 0,
      inputTokens: 90,
      outputTokens: 10,
      model: "cli",
      durationMs: 2000,
    });

    const { results } = await rescanFindings([makeFinding()], "/repo");

    expect(mockSendPromptViaCli).toHaveBeenCalledOnce();
    expect(mockSendPrompt).not.toHaveBeenCalled();
    expect(results[0].verdict).toBe("STILL_PRESENT");
  });

  it("lets opts.engine override the globally resolved backend", async () => {
    process.env.AUDIT_USE_CLI = "true";

    const { results } = await rescanFindings([makeFinding()], "/repo", {
      engine: "claude_api",
    });

    expect(mockSendPrompt).toHaveBeenCalledOnce();
    expect(mockSendPromptViaCli).not.toHaveBeenCalled();
    expect(results[0].verdict).toBe("FIXED");
  });

  it("passes correct timeouts", async () => {
    process.env.AUDIT_USE_CLI = "false";
    await rescanFindings([makeFinding()], "/repo");

    const callArgs = mockSendPrompt.mock.calls[0];
    expect(callArgs[2]).toEqual({
      timeoutMs: 90_000,
      model: "claude-sonnet-4-6",
    });
  });

  it("passes correct CLI options", async () => {
    process.env.AUDIT_USE_CLI = "true";

    mockSendPromptViaCli.mockResolvedValue({
      content: JSON.stringify({ results: [{ findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "ok" }] }),
      tokensUsed: 0,
      inputTokens: 75,
      outputTokens: 25,
      model: "cli",
      durationMs: 1000,
    });

    await rescanFindings([makeFinding()], "/repo");

    const callArgs = mockSendPromptViaCli.mock.calls[0];
    expect(callArgs[3]).toEqual({ timeoutMs: 180_000, maxTurns: 5 });
  });

  it("names its repository and its read-only tools", async () => {
    await rescanFindings([makeFinding()], "/repo", { engine: "claude_cli" });

    expect(vi.mocked(sendQualityPrompt).mock.calls[0][2]).toMatchObject({
      engine: "claude_cli",
      repoPath: "/repo",
      cliTools: ["Read", "Grep", "Glob"],
    });
  });

  it("batches findings > 10 into multiple calls", async () => {
    const findings = Array.from({ length: 12 }, (_, i) =>
      makeFinding({ id: `f${i}`, findingRef: `H-${String(i).padStart(2, "0")}` })
    );

    let callCount = 0;
    mockSendPrompt.mockImplementation(async () => {
      callCount++;
      const batchSize = callCount === 1 ? 10 : 2;
      return {
        content: JSON.stringify({
          results: Array.from({ length: batchSize }, (_, i) => ({
            findingId: `f${(callCount - 1) * 10 + i}`,
            verdict: "FIXED",
            confidence: "HIGH",
            reasoning: "Fixed",
          })),
        }),
        tokensUsed: 500,
        inputTokens: 400,
        outputTokens: 100,
        model: "claude-sonnet-4-6",
        durationMs: 1000,
      };
    });

    const { results } = await rescanFindings(findings, "/repo");

    expect(mockSendPrompt).toHaveBeenCalledTimes(2);
    expect(results).toHaveLength(12);
  });

  it("handles findings without filePath (conceptual)", async () => {
    const finding = makeFinding({ filePath: null, lineNumber: null, codeSnippet: null });

    await rescanFindings([finding], "/repo");

    // Should still call sendPrompt — just without file context
    expect(mockSendPrompt).toHaveBeenCalledOnce();
    const userMessage = mockSendPrompt.mock.calls[0][1] as string;
    expect(userMessage).toContain("conceptual/architectural");
  });

  it("includes finding details in user message", async () => {
    await rescanFindings([makeFinding()], "/repo");

    const userMessage = mockSendPrompt.mock.calls[0][1] as string;
    expect(userMessage).toContain("H-01");
    expect(userMessage).toContain("Test Finding");
    expect(userMessage).toContain("src/test.ts");
    expect(userMessage).toContain("line 42");
    expect(userMessage).toContain("**Finding ID:** f1");
  });

  // --- Per-batch resilience: a single malformed/failed batch must NOT abort the
  // whole rescan (which would fail an otherwise-successful comparative reconcile).
  // Failed batches default to STILL_PRESENT (conservative — never falsely FIXED).

  it("does not throw when a batch returns a non-JSON response", async () => {
    process.env.AUDIT_USE_CLI = "false";
    // Simulates "Not logged in" / conversational CLI output with no JSON object.
    mockSendPrompt.mockResolvedValue({
      content: "Not logged in. Please run /login",
      tokensUsed: 0,
      inputTokens: 40,
      outputTokens: 5,
      model: "claude-sonnet-4-6",
      durationMs: 10,
    });

    const finding = makeFinding({ id: "fX" });
    const { results } = await rescanFindings([finding], "/repo");

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ findingId: "fX", verdict: "STILL_PRESENT" });
  });

  it("does not throw when a batch response is missing the results array", async () => {
    process.env.AUDIT_USE_CLI = "false";
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({ data: [] }),
      tokensUsed: 0,
      inputTokens: 40,
      outputTokens: 5,
      model: "claude-sonnet-4-6",
      durationMs: 10,
    });

    const { results } = await rescanFindings([makeFinding({ id: "fY" })], "/repo");

    expect(results).toHaveLength(1);
    expect(results[0].verdict).toBe("STILL_PRESENT");
    expect(results[0].findingId).toBe("fY");
  });

  it("returns and stores a public explanation when the LLM call rejects", async () => {
    const cause = "Claude CLI timeout in /srv/clones/p1 sk-test1234567890abcdef";
    mockSendPrompt.mockRejectedValue(new Error(cause));

    const findings = [makeFinding({ id: "fZ" })];
    const { results } = await rescanFindings(findings, "/repo", {
      engine: "claude_api",
      usage: { auditRunId: "run-1", projectId: "p1", trigger: "manual_recheck" },
    });
    mockFindingUpdate.mockResolvedValueOnce({ count: 1 });
    await applyVerificationResults({ runId: "run-1", findings, results, trigger: "manual_recheck" });

    expect(results).toHaveLength(1);
    expect(results[0].verdict).toBe("STILL_PRESENT");
    const reasoning = "Re-check failed. The details are in the server log (run run-1).";
    expect(results[0].reasoning).toBe(reasoning);
    expect(mockFindingUpdate.mock.lastCall?.[0].data.sourceMetadata.recheck).toMatchObject({
      failed: true, reasoning,
    });
    expect(log.error).toHaveBeenCalledWith("failure_text_detail", {
      phase: "recheck", projectId: "p1", runId: "run-1", error: cause,
    });
  });

  it("redacts verdict reasoning before the 300-character cut", async () => {
    const prefix = "x".repeat(289) + " ";
    mockSendPromptViaCli.mockResolvedValueOnce({
      content: JSON.stringify({ results: [{
        findingId: "f1", verdict: "STILL_PRESENT", confidence: "HIGH",
        reasoning: prefix + "sk-test1234567890abcdef",
      }] }),
    });

    const { results } = await rescanFindings([makeFinding({ id: "f1" })], "/repo", { engine: "claude_cli" });
    expect(results[0].reasoning).toBe((prefix + "sk-***REDACTED***").slice(0, 300));
  });

  it("marks the results of a failed batch as failed, and real verdicts not", async () => {
    process.env.AUDIT_USE_CLI = "false";
    mockSendPrompt.mockRejectedValueOnce(new Error("no result after 6 turn(s)"));
    const crashed = await rescanFindings([makeFinding({ id: "f1" })], "/repo");
    expect(crashed.results[0].failed).toBe(true);
    // Reconcile reads the verdict: a check that did not run is never a fix.
    expect(crashed.results[0].verdict).toBe("STILL_PRESENT");

    mockSendPrompt.mockResolvedValueOnce({
      content: JSON.stringify({
        results: [
          { findingId: "f1", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "Still there" },
        ],
      }),
      tokensUsed: 10,
      inputTokens: 5,
      outputTokens: 5,
      model: "claude-sonnet-4-6",
      durationMs: 10,
    });
    const real = await rescanFindings([makeFinding({ id: "f1" })], "/repo");
    expect(real.results[0].verdict).toBe("STILL_PRESENT");
    expect(real.results[0].reasoning).toBe("Still there");
    expect(real.results[0].failed).toBeUndefined();
  });

  it("isolates a malformed batch — other batches keep their real verdicts", async () => {
    process.env.AUDIT_USE_CLI = "false";
    const findings = Array.from({ length: 12 }, (_, i) =>
      makeFinding({ id: `f${i}`, findingRef: `H-${String(i).padStart(2, "0")}` })
    );

    let callCount = 0;
    mockSendPrompt.mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        // First batch (10 findings) is valid and all FIXED.
        return {
          content: JSON.stringify({
            results: Array.from({ length: 10 }, (_, i) => ({
              findingId: `f${i}`,
              verdict: "FIXED",
              confidence: "HIGH",
              reasoning: "Fixed",
              evidence: { file: "src/test.ts", line: 42, quote: "fixed" },
            })),
          }),
          tokensUsed: 500,
          inputTokens: 400,
          outputTokens: 100,
          model: "claude-sonnet-4-6",
          durationMs: 1000,
        };
      }
      // Second batch (2 findings) returns garbage.
      return {
        content: "I cannot produce JSON right now",
        tokensUsed: 0,
        inputTokens: 40,
        outputTokens: 5,
        model: "claude-sonnet-4-6",
        durationMs: 10,
      };
    });

    const { results } = await rescanFindings(findings, "/repo");

    expect(results).toHaveLength(12);
    expect(results.slice(0, 10).every((r) => r.verdict === "FIXED")).toBe(true);
    // The malformed batch's findings are conservatively kept as still-present.
    expect(results.slice(10).every((r) => r.verdict === "STILL_PRESENT")).toBe(true);
    expect(results.map((r) => r.findingId)).toEqual(findings.map((f) => f.id));
  });

  it("records one RECONCILE_RESCAN usage row per batch when usage context is present", async () => {
    const findings = Array.from({ length: 12 }, (_, i) =>
      makeFinding({ id: `f${i}`, findingRef: `H-${String(i).padStart(2, "0")}` })
    );

    let callCount = 0;
    mockSendPrompt.mockImplementation(async () => {
      callCount++;
      const batchSize = callCount === 1 ? 10 : 2;
      return {
        content: JSON.stringify({
          results: Array.from({ length: batchSize }, (_, i) => ({
            findingId: `f${(callCount - 1) * 10 + i}`,
            verdict: "FIXED",
            confidence: "HIGH",
            reasoning: "Fixed",
          })),
        }),
        tokensUsed: 500,
        inputTokens: 400,
        outputTokens: 100,
        model: "claude-sonnet-4-6",
        durationMs: 1000,
      };
    });

    await rescanFindings(findings, "/repo", {
      usage: {
        userId: "user-1",
        projectId: "project-1",
        auditRunId: "run-1",
        trigger: "reconcile",
      },
    });

    expect(mockRecordUsage).toHaveBeenCalledTimes(2);
    expect(mockRecordUsage).toHaveBeenNthCalledWith(1, expect.objectContaining({
      userId: "user-1",
      projectId: "project-1",
      auditRunId: "run-1",
      kind: "RECONCILE_RESCAN",
      metadata: {
        trigger: "reconcile",
        batch: 0,
        findingCount: 10,
      },
    }));
    expect(mockRecordUsage).toHaveBeenNthCalledWith(2, expect.objectContaining({
      kind: "RECONCILE_RESCAN",
      metadata: {
        trigger: "reconcile",
        batch: 1,
        findingCount: 2,
      },
    }));
  });

  it("skips recording when usage context is absent", async () => {
    await rescanFindings([makeFinding()], "/repo");
    expect(mockRecordUsage).not.toHaveBeenCalled();
  });

  it("records CLI rescans with a zero cost override so the token ledger stays complete", async () => {
    process.env.AUDIT_USE_CLI = "true";
    mockSendPromptViaCli.mockResolvedValue({
      content: JSON.stringify({
        results: [{ findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "ok" }],
      }),
      tokensUsed: 100,
      inputTokens: 75,
      outputTokens: 25,
      model: "cli",
      durationMs: 1000,
    });

    await rescanFindings([makeFinding()], "/repo", {
      usage: { userId: "user-1", trigger: "manual_recheck" },
    });

    // CLI tokens are real but cost nothing on the platform cap — they still feed
    // the history_tokens estimate, so we record the row with costUsdOverride: 0
    // (same rule phase-detect and match-semantic already follow).
    expect(mockRecordUsage).toHaveBeenCalledTimes(1);
    expect(mockRecordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        kind: "RECONCILE_RESCAN",
        inputTokens: 75,
        outputTokens: 25,
        costUsdOverride: 0,
        metadata: { trigger: "manual_recheck", batch: 0, findingCount: 1 },
      })
    );
  });

  it("records usage before parsing so malformed responses still count", async () => {
    mockSendPrompt.mockResolvedValue({
      content: "not json",
      tokensUsed: 100,
      inputTokens: 80,
      outputTokens: 20,
      model: "claude-sonnet-4-6",
      durationMs: 1000,
    });

    const { results } = await rescanFindings([makeFinding()], "/repo", {
      usage: { userId: "user-1", trigger: "reconcile" },
    });

    expect(mockRecordUsage).toHaveBeenCalledTimes(1);
    expect(results[0]).toMatchObject({ verdict: "STILL_PRESENT" });
  });
});

describe("rescanFindings: call cap", () => {
  // Conceptual findings keep the run off the filesystem.
  const conceptual = (count: number): FindingForRescan[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `f${i}`,
      title: `Finding ${i}`,
      description: "d",
      filePath: null,
      lineNumber: null,
      codeSnippet: null,
      suggestion: null,
      severity: "HIGH",
      findingRef: `F-${i}`,
    }));

  // Answers STILL_PRESENT for every finding the batch names.
  const stillPresentForBatch = async (_system: string, user: string) => ({
    content: JSON.stringify({
      results: [...user.matchAll(/\*\*Finding ID:\*\* (\S+)/g)].map((m) => ({
        findingId: m[1],
        verdict: "STILL_PRESENT",
        confidence: "HIGH",
        reasoning: "still there",
      })),
    }),
    tokensUsed: 0,
    inputTokens: 90,
    outputTokens: 10,
    model: "cli",
    durationMs: 10,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockSendPromptViaCli.mockImplementation(stillPresentForBatch);
    mockSendPrompt.mockImplementation(stillPresentForBatch);
  });

  it("sends at most 50 batches on a CLI engine and leaves the rest without a verdict", async () => {
    const findings = conceptual(510);

    const run = await rescanFindings(findings, "/repo", { engine: "claude_cli" });

    expect(mockSendPromptViaCli).toHaveBeenCalledTimes(50);
    expect(run.results).toHaveLength(500);
    // Readers default a finding with no verdict to STILL_PRESENT.
    const verdictIds = new Set(run.results.map((r) => r.findingId));
    expect(findings.slice(500).some((f) => verdictIds.has(f.id))).toBe(false);
    expect(run.droppedDueToCallCap).toBe(10);
    expect(run.droppedDueToBudget).toBe(0);
    expect(log.warn).toHaveBeenCalledWith(
      "[Rescan] Call cap reached; stopping rescan",
      expect.objectContaining({ droppedDueToCallCap: 10, maxCalls: 50 })
    );
  });

  it("caps a BYOK run, which the USD budget never gates", async () => {
    const run = await rescanFindings(conceptual(510), "/repo", {
      engine: "claude_api",
      keyConfig: { keySource: "byok", apiKey: "sk-test" },
    });

    expect(mockSendPrompt).toHaveBeenCalledTimes(50);
    expect(run.droppedDueToCallCap).toBe(10);
    expect(run.droppedDueToBudget).toBe(0);
  });

  it("reports no dropped finding when every batch fits under the cap", async () => {
    const run = await rescanFindings(conceptual(500), "/repo", { engine: "claude_cli" });

    expect(mockSendPromptViaCli).toHaveBeenCalledTimes(50);
    expect(run.droppedDueToCallCap).toBe(0);
  });
});

describe("rescanFindings: abort signal", () => {
  const twoBatches = Array.from({ length: 15 }, (_, i) => ({
    id: `f${i}`,
    title: `Finding ${i}`,
    description: "d",
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    severity: "HIGH",
    findingRef: `F-${i}`,
  }));

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sends no further batch and rejects with the reason", async () => {
    const controller = new AbortController();
    const reason = new Error("lock lost");
    mockSendPrompt.mockImplementation(async () => {
      controller.abort(reason);
      return {
        content: JSON.stringify({ results: [] }),
        tokensUsed: 1,
        inputTokens: 1,
        outputTokens: 1,
        model: "claude-sonnet-4-6",
        durationMs: 1,
      };
    });

    await expect(
      rescanFindings(twoBatches, "/repo", { engine: "claude_api", signal: controller.signal })
    ).rejects.toBe(reason);
    expect(mockSendPrompt).toHaveBeenCalledTimes(1);
  });

  it("passes the signal to the engine client", async () => {
    const { signal } = new AbortController();
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({ results: [] }),
      tokensUsed: 1,
      inputTokens: 1,
      outputTokens: 1,
      model: "claude-sonnet-4-6",
      durationMs: 1,
    });

    await rescanFindings([twoBatches[0]], "/repo", { engine: "claude_api", signal });

    expect(vi.mocked(sendQualityPrompt).mock.calls[0][2].signal).toBe(signal);
  });

  it("an abort during the last prompt rejects with the reason, not with failed verdicts", async () => {
    const controller = new AbortController();
    const reason = new Error("lock lost");
    mockSendPrompt.mockImplementation(async () => {
      controller.abort(reason);
      throw new Error("Request was aborted.");
    });

    await expect(
      rescanFindings([twoBatches[0]], "/repo", {
        engine: "claude_api",
        signal: controller.signal,
      })
    ).rejects.toBe(reason);
  });

  it("an abort while the batch context is read sends no prompt", async () => {
    const controller = new AbortController();
    const reason = new Error("lock lost");
    mockRealpath.mockImplementation(async (p: string) => p);
    mockStat.mockResolvedValue({ isFile: () => true, size: 12 });
    mockReadFile.mockImplementation(async () => {
      controller.abort(reason);
      return "const x = 1;";
    });

    await expect(
      rescanFindings([{ ...twoBatches[0], filePath: "src/a.ts" }], "/repo", {
        engine: "claude_api",
        signal: controller.signal,
      })
    ).rejects.toBe(reason);
    expect(mockReadFile).toHaveBeenCalled();
    expect(mockSendPrompt).not.toHaveBeenCalled();
  });
});

describe("rescanFindings: graph store", () => {
  const GRAPH_DB_PATH = "/clones/graphs/project-1/graph.sqlite";
  const finding: FindingForRescan = {
    id: "f1",
    title: "Session fixation",
    description: "The session id survives login",
    filePath: "src/auth.ts",
    lineNumber: 2,
    codeSnippet: null,
    suggestion: null,
    severity: "HIGH",
    findingRef: "H-01",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        results: [{ findingId: "f1", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "x" }],
      }),
      tokensUsed: 10,
      inputTokens: 8,
      outputTokens: 2,
      model: "claude-sonnet-4-6",
      durationMs: 1,
    });
    mockRealpath.mockImplementation(async (p) => String(p));
    mockStat.mockResolvedValue({ size: 50 } as ReturnType<typeof import("fs").statSync>);
    mockReadFile.mockImplementation(async (p) =>
      String(p).endsWith("auth.ts")
        ? "export function login() {\n  return session;\n}"
        : "// caller\nlogin();"
    );
    mockQueryGraphStore.mockResolvedValue({
      rows: [{ file: "src/routes/login.ts" }],
      truncated: false,
    });
    // `src/` holds the flagged file and one same-extension sibling.
    mockReaddir.mockResolvedValue([
      { name: "auth.ts", isFile: () => true },
      { name: "session.ts", isFile: () => true },
    ]);
  });

  it("asks the store at graphDbPath for the callers of the flagged symbol", async () => {
    await rescanFindings([finding], "/repo", {
      engine: "claude_api",
      graphDbPath: GRAPH_DB_PATH,
    });

    expect(mockQueryGraphStore).toHaveBeenCalledWith(GRAPH_DB_PATH, {
      action: "callers_of",
      args: { symbol: "src/auth.ts:login", limit: 5 },
    });
    const userMessage = String(mockSendPrompt.mock.calls[0][1]);
    expect(userMessage).toContain("Possible fix locations");
    expect(userMessage).toContain("src/routes/login.ts");
  });

  it.each([
    ["null", { graphDbPath: null }],
    ["missing", {}],
  ])("reads no graph when graphDbPath is %s, and falls back to the siblings", async (_label, graphOpts) => {
    await rescanFindings([finding], "/repo", { engine: "claude_api", ...graphOpts });

    expect(mockQueryGraphStore).not.toHaveBeenCalled();
    const userMessage = String(mockSendPrompt.mock.calls[0][1]);
    expect(userMessage).not.toContain("src/routes/login.ts");
    expect(userMessage).toContain("Possible fix locations");
    expect(userMessage).toContain("src/session.ts");
  });

  it("adds no graph neighbors when the store file is missing", async () => {
    mockQueryGraphStore.mockRejectedValue(new FakeGraphDbNotFoundError());

    const { results } = await rescanFindings([finding], "/repo", {
      engine: "claude_api",
      graphDbPath: GRAPH_DB_PATH,
    });

    expect(mockQueryGraphStore).toHaveBeenCalledOnce();
    expect(results).toHaveLength(1);
    const userMessage = String(mockSendPrompt.mock.calls[0][1]);
    expect(userMessage).not.toContain("src/routes/login.ts");
    expect(userMessage).toContain("src/session.ts");
  });
});

// --- verifyFixedVerdicts: a FIXED verdict must cite code that is in the repository ---

describe("verifyFixedVerdicts on a real repository", () => {
  // The fs mocks of this file delegate to the real module here.
  let base: string;
  let repo: string;

  const finding = (overrides?: Partial<FindingForRescan>): FindingForRescan => ({
    id: "f1",
    title: "SQL injection",
    description: "Raw query",
    filePath: "src/db.ts",
    lineNumber: 2,
    codeSnippet: "db.raw(input)",
    suggestion: null,
    severity: "HIGH",
    findingRef: "H-01",
    ...overrides,
  });

  const fixed = (file: string, quote: string) => ({
    findingId: "f1",
    verdict: "FIXED" as const,
    confidence: "HIGH" as const,
    reasoning: "The query is parameterized",
    evidence: { file, quote },
  });

  const verify = async (result: ReturnType<typeof fixed>, f = finding()) =>
    (await verifyFixedVerdicts([result], [f], repo))[0];

  // process.platform is configurable: a test can stand in for another system.
  const hostPlatform = process.platform;
  const setPlatform = (platform: NodeJS.Platform) =>
    Object.defineProperty(process, "platform", { value: platform });

  const expectDowngraded = (result: Awaited<ReturnType<typeof verify>>, reason: RegExp) => {
    expect(result.verdict).toBe("STILL_PRESENT");
    expect(result.confidence).toBe("LOW");
    expect(result.reasoning).toMatch(/^The query is parameterized \(downgraded: /);
    expect(result.reasoning).toMatch(reason);
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    const realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    mockReadFile.mockImplementation(realFs.readFile);
    mockStat.mockImplementation(realFs.stat);
    mockLstat.mockImplementation(realFs.lstat);
    mockRealpath.mockImplementation(realFs.realpath);
    mockReaddir.mockImplementation(realFs.readdir);
    mockOpen.mockImplementation(realFs.open);
    mockReadlink.mockImplementation((path) => realFs.readlink(path));

    base = mkdtempSync(join(tmpdir(), "rescan-verify-"));
    repo = join(base, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "src/db.ts"),
      "export function find(id: string) {\n  return db.query(\"SELECT * FROM t WHERE id = $1\",\n      [id]);\n}\n"
    );
    // A file outside the repository that holds the same code.
    writeFileSync(join(base, "outside.ts"), "return db.query(\"SELECT * FROM t WHERE id = $1\", [id]);\n");
  });

  afterEach(() => {
    setPlatform(hostPlatform);
    for (const locked of [join(repo, "src/locked.ts"), join(repo, "sealed")]) {
      if (existsSync(locked)) chmodSync(locked, 0o755);
    }
    rmSync(base, { recursive: true, force: true });
    resetFileSystemMocks();
  });

  it("keeps FIXED when the quote is in the cited file", async () => {
    const result = fixed("src/db.ts", "return db.query(\"SELECT * FROM t WHERE id = $1\",");
    expect(await verify(result)).toEqual(result);
  });

  it("resolves the cited path with the repository resolver (ADR-11)", async () => {
    const result = fixed("src/db.ts", "return db.query(\"SELECT * FROM t WHERE id = $1\",");
    expect(await verify(result)).toEqual(result);
    expect(resolveContainedPath).toHaveBeenCalledWith(repo, "src/db.ts");
  });

  it("ignores whitespace differences between the quote and the file", async () => {
    const result = fixed("src/db.ts", "return db.query(\"SELECT * FROM t WHERE id = $1\",  [id]);");
    expect((await verify(result)).verdict).toBe("FIXED");
  });

  it("downgrades a quote that is not in the cited file, with the reason", async () => {
    const result = await verify(fixed("src/db.ts", "db.query(sql, params)"));
    expectDowngraded(result, /\(downgraded: the cited quote was not found in the cited file\)$/);
    expect(result.reasoning).not.toContain("src/db.ts");
  });

  it.each(["", "   \n\t "])("downgrades an empty quote (%j)", async (quote) => {
    expectDowngraded(await verify(fixed("src/db.ts", quote)), /quote is empty/);
  });

  it("keeps FIXED for \"file removed\" when the finding's own file is gone", async () => {
    unlinkSync(join(repo, "src/db.ts"));
    expect((await verify(fixed("src/db.ts", "file removed"))).verdict).toBe("FIXED");
    expect((await verify(fixed("./src/db.ts", " File  removed "))).verdict).toBe("FIXED");
  });

  it("downgrades \"file removed\" on a missing file that is not the finding's", async () => {
    expectDowngraded(
      await verify(fixed("src/other.ts", "file removed")),
      /not the file of the finding/
    );
  });

  it("downgrades \"file removed\" when the finding's file still exists", async () => {
    expectDowngraded(await verify(fixed("src/db.ts", "file removed")), /still exists/);
  });

  // A finding's path can be a pattern, a list or a path with a line note. It
  // names no single file, so no file at it does not prove a fix, even when
  // the code it points to is still there. A path with whitespace counts as
  // such a path, a real file name with a space too: no rule tells
  // "src/My Module.ts" apart from "Dockerfile and Makefile".
  it.each([
    "src/**/db.ts",
    "src/db?.ts",
    "src/{db,api}.ts",
    "src/db.ts and src/api.ts",
    "src/db.ts L2",
    "src/db.ts#L2",
    "src/db.ts, src/api.ts",
    "src/db.ts (line 2)",
    "src/db.ts\tsrc/api.ts",
    "src/api and src/db",
    "Dockerfile and Makefile",
    "src/db.ts,src/api.ts",
    "src/db.ts;src/api.ts",
    "src/My Module.ts",
    "src/My.Test File.ts",
    "src/db.ts:42",
  ])("downgrades \"file removed\" on a finding path that names no single file (%s)", async (path) => {
    expectDowngraded(
      await verify(fixed(path, "file removed"), finding({ filePath: path })),
      /not a single file path/
    );
  });

  it("keeps FIXED for \"file removed\" under a [param] route segment", async () => {
    const path = "src/app/[id]/route.ts";
    expect((await verify(fixed(path, "file removed"), finding({ filePath: path }))).verdict).toBe(
      "FIXED"
    );
  });

  it.each([
    ["a .. path", "../outside.ts"],
    ["an absolute path", () => join(base, "outside.ts")],
  ])("downgrades a quote cited from %s outside the repository", async (_label, file) => {
    const cited = typeof file === "function" ? file() : file;
    expectDowngraded(
      await verify(fixed(cited, "return db.query(\"SELECT * FROM t WHERE id = $1\", [id]);")),
      /not a file in the repository/
    );
  });

  it.each([
    ["a .. path", "../gone.ts"],
    ["an absolute path", () => join(base, "gone.ts")],
  ])("downgrades \"file removed\" on %s, even when it is the finding's path", async (_label, file) => {
    const cited = typeof file === "function" ? file() : file;
    expectDowngraded(
      await verify(fixed(cited, "file removed"), finding({ filePath: cited })),
      /outside the repository/
    );
  });

  it("downgrades \"file removed\" under a directory link that leaves the repository", async () => {
    mkdirSync(join(base, "elsewhere"));
    symlinkSync(join(base, "elsewhere"), join(repo, "linked"));
    expectDowngraded(
      await verify(fixed("linked/gone.ts", "file removed"), finding({ filePath: "linked/gone.ts" })),
      /outside the repository/
    );
  });

  // Root reads a file whatever its mode, so `chmod 000` blocks nothing there.
  const runsAsRoot = process.getuid?.() === 0;

  it.skipIf(runsAsRoot)("downgrades a quote from a file it cannot read", async () => {
    writeFileSync(join(repo, "src/locked.ts"), "const safe = sanitize(x);\n");
    chmodSync(join(repo, "src/locked.ts"), 0o000);
    expectDowngraded(
      await verify(fixed("src/locked.ts", "const safe = sanitize(x);")),
      /could not be read/
    );
  });

  it.skipIf(runsAsRoot)("an access error does not prove that the file was removed", async () => {
    mkdirSync(join(repo, "sealed"));
    writeFileSync(join(repo, "sealed/db.ts"), "db.raw(input)\n");
    chmodSync(join(repo, "sealed"), 0o000);
    expectDowngraded(
      await verify(fixed("sealed/db.ts", "file removed"), finding({ filePath: "sealed/db.ts" })),
      /could not confirm/
    );
  });

  it("downgrades a quote cited from a directory", async () => {
    expectDowngraded(await verify(fixed("src", "export function")), /not a file in the repository/);
  });

  // The parser cuts only the last `:N` of a location: "src/db.ts:42:7" is
  // stored as "src/db.ts:42", a path no file is at.
  it("downgrades \"file removed\" on a stored path that keeps a line note", async () => {
    const parsed = parseAuditResult(
      "---\ngrade: B\n---\n\n### H-01: SQL injection\n**File:** `src/db.ts:42:7`\n**Risk:** Risk\n"
    );
    const path = parsed.findings[0].filePath;
    expect(path).toBe("src/db.ts:42");
    expectDowngraded(
      await verify(fixed("src/db.ts:42", "file removed"), finding({ filePath: path })),
      /not a single file path/
    );
  });

  describe("a Windows drive path is not a repository path", () => {
    const drivePath = "C:/work/src/db.ts";

    it("downgrades a quote cited from a drive path, even with a C: folder in the repository", async () => {
      mkdirSync(join(repo, "C:/work/src"), { recursive: true });
      writeFileSync(join(repo, drivePath), "const safe = sanitize(x);\n");
      expectDowngraded(
        await verify(fixed(drivePath, "const safe = sanitize(x);")),
        /not a file in the repository/
      );
    });

    it("downgrades \"file removed\" on a drive path, even when it is the finding's path", async () => {
      const result = await verify(fixed(drivePath, "file removed"), finding({ filePath: drivePath }));
      expect(result.verdict).toBe("STILL_PRESENT");
      expect(result.confidence).toBe("LOW");
    });
  });

  // A refresh renames the old checkout away, then the new one in. The first
  // look at the cited path falls between the two renames.
  describe("a checkout replaced during a \"file removed\" check", () => {
    const replaceDuringFirstLook = async (fresh: string) => {
      const realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
      mockLstat.mockImplementationOnce(async (path: string) => {
        renameSync(repo, join(base, "old"));
        try {
          return await realFs.lstat(path);
        } finally {
          renameSync(fresh, repo);
        }
      });
    };

    it("keeps the finding open when both checkouts hold the file", async () => {
      const fresh = join(base, "fresh");
      cpSync(repo, fresh, { recursive: true });
      await replaceDuringFirstLook(fresh);
      const result = await verify(fixed("src/db.ts", "file removed"));
      expect(result.verdict).toBe("STILL_PRESENT");
      expect(result.confidence).toBe("LOW");
    });

    it("keeps the finding open when its file comes back in the same checkout", async () => {
      const file = join(repo, "src/db.ts");
      const realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
      mockLstat.mockImplementationOnce(async (path: string) => {
        renameSync(file, join(base, "db.ts.moved"));
        try {
          return await realFs.lstat(path);
        } finally {
          renameSync(join(base, "db.ts.moved"), file);
        }
      });
      expectDowngraded(await verify(fixed("src/db.ts", "file removed")), /still exists/);
    });

    it("does not confirm a removal that two checkouts saw", async () => {
      const fresh = join(base, "fresh");
      mkdirSync(join(fresh, "src"), { recursive: true });
      await replaceDuringFirstLook(fresh);
      expectDowngraded(await verify(fixed("src/db.ts", "file removed")), /could not confirm/);
    });
  });

  // On Linux, /proc names the file an open handle holds. A directory swapped
  // for a link between the path check and the open leaves the handle on
  // another file.
  it("downgrades a quote when /proc names another file than the cited one", async () => {
    setPlatform("linux");
    mockReadlink.mockResolvedValueOnce(join(realpathSync(base), "outside.ts"));
    expectDowngraded(
      await verify(fixed("src/db.ts", "return db.query(\"SELECT * FROM t WHERE id = $1\",")),
      /changed during the check/
    );
  });

  it("keeps FIXED when /proc names the cited file", async () => {
    setPlatform("linux");
    mockReadlink.mockResolvedValueOnce(realpathSync(join(repo, "src/db.ts")));
    const result = fixed("src/db.ts", "return db.query(\"SELECT * FROM t WHERE id = $1\",");
    expect(await verify(result)).toEqual(result);
  });

  // Neither /proc nor an open that refuses every link: nothing ties the handle
  // to the cited path, so the quote proves nothing.
  it("downgrades a quote on a system that cannot tie the read to the cited path", async () => {
    setPlatform("freebsd");
    mockReadlink.mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    expectDowngraded(
      await verify(fixed("src/db.ts", "return db.query(\"SELECT * FROM t WHERE id = $1\",")),
      /cannot be checked safely on this system/
    );
  });

  it("throws the abort reason when the check is canceled during its only file read", async () => {
    const controller = new AbortController();
    const realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    mockOpen.mockImplementationOnce(async (...args: Parameters<typeof realFs.open>) => {
      controller.abort(new Error("canceled"));
      return realFs.open(...args);
    });
    await expect(
      verifyFixedVerdicts(
        [fixed("src/db.ts", "return db.query(")],
        [finding()],
        repo,
        controller.signal
      )
    ).rejects.toThrow("canceled");
  });

  it.skipIf(process.platform === "win32")(
    "downgrades a quote cited from a FIFO without waiting for a writer",
    async () => {
      execFileSync("mkfifo", [join(repo, "src/pipe.ts")], { env: { PATH: "/usr/bin:/bin" } });
      expectDowngraded(await verify(fixed("src/pipe.ts", "anything")), /not a file in the repository/);
    }
  );

  it("reads a file once when two citations name it, one through a link", async () => {
    mkdirSync(join(repo, "lib"));
    symlinkSync(join(repo, "src/db.ts"), join(repo, "lib/alias.ts"));
    const quote = "return db.query(\"SELECT * FROM t WHERE id = $1\",";
    const results = [
      { ...fixed("src/db.ts", quote), findingId: "f1" },
      { ...fixed("lib/alias.ts", quote), findingId: "f2" },
    ];
    const verified = await verifyFixedVerdicts(results, [finding(), finding({ id: "f2" })], repo);
    expect(verified.map((r) => r.verdict)).toEqual(["FIXED", "FIXED"]);
    expect(mockOpen).toHaveBeenCalledTimes(1);
  });

  it("leaves other verdicts and failed checks alone", async () => {
    const others = [
      { findingId: "f1", verdict: "STILL_PRESENT" as const, confidence: "HIGH" as const, reasoning: "x", evidence: null },
      { findingId: "f2", verdict: "PARTIALLY_FIXED" as const, confidence: "MEDIUM" as const, reasoning: "y", evidence: { file: "nope.ts", quote: "z" } },
      { findingId: "f3", verdict: "STILL_PRESENT" as const, confidence: "LOW" as const, reasoning: "crash", evidence: null, failed: true },
    ];
    expect(await verifyFixedVerdicts(others, [finding()], repo)).toEqual(others);
  });

  it.each([
    [null, "no cited evidence"],
    [{ file: "src/db.ts", quote: "missing()" }, "the cited quote was not found in the cited file"],
  ] as const)("keeps the downgrade reason after a long explanation with evidence %j", async (evidence, reason) => {
    const note = `(downgraded: ${reason})`;
    const masked = 'PASSWORD="***REDACTED***"';
    const prefix = "a".repeat(300 - note.length - masked.length - 2) + " ";
    mockSendPrompt.mockResolvedValueOnce({
      content: JSON.stringify({
        results: [{
          findingId: "f1", verdict: "FIXED", confidence: "HIGH",
          reasoning: prefix + "PASSWORD=\"" + "x".repeat(128) + "\"",
          evidence,
        }],
      }),
      tokensUsed: 10, inputTokens: 8, outputTokens: 2, model: "claude-sonnet-4-6", durationMs: 1,
    });
    const { results: [result] } = await rescanFindings([finding()], repo, { engine: "claude_api" });
    expect(result.verdict).toBe("STILL_PRESENT");
    expect(result.reasoning.length).toBeLessThanOrEqual(300);
    expect(result.reasoning).not.toContain("xxxx");
    expect(result.reasoning).toBe(prefix + masked + " " + note);
  });

  it("rescanFindings checks every FIXED verdict against the repository", async () => {
    expect(realpathSync(repo)).toBeTruthy();
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        results: [
          { findingId: "f1", verdict: "FIXED", confidence: "HIGH", reasoning: "Parameterized", evidence: { file: "src/db.ts", quote: "db.prepare(sql)" } },
        ],
      }),
      tokensUsed: 10,
      inputTokens: 8,
      outputTokens: 2,
      model: "claude-sonnet-4-6",
      durationMs: 1,
    });

    const { results } = await rescanFindings([finding()], repo, { engine: "claude_api" });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ findingId: "f1", verdict: "STILL_PRESENT", confidence: "LOW" });
    expect(results[0].reasoning).toBe(
      "Parameterized (downgraded: the cited quote was not found in the cited file)"
    );
  });

  // The raw cited path is checked before any normalization: a trim or a folded
  // `..` would check another path than the one cited, and an absent one reads
  // as a removed file.
  describe("a cited path is checked as written", () => {
    it.each([
      ["trailing whitespace", "src/a.ts "],
      ["leading whitespace", " src/a.ts"],
    ])("keeps \"file removed\" open on a path with %s whose file exists", async (_label, path) => {
      mkdirSync(join(repo, " src"));
      writeFileSync(join(repo, path), "db.raw(input)\n");
      expectDowngraded(
        await verify(fixed(path, "file removed"), finding({ filePath: path })),
        /not a single file path/
      );
    });

    it("keeps \"file removed\" open on a .. segment through a directory link", async () => {
      // src/link/.. is lib/, where the finding's file still is; folded, the
      // path names src/a.ts, which does not exist.
      mkdirSync(join(repo, "lib/sub"), { recursive: true });
      writeFileSync(join(repo, "lib/a.ts"), "db.raw(input)\n");
      symlinkSync(join(repo, "lib/sub"), join(repo, "src/link"));
      const path = "src/link/../a.ts";
      expectDowngraded(
        await verify(fixed(path, "file removed"), finding({ filePath: path })),
        /outside the repository/
      );
    });

    it.each([
      ["a .. segment under a missing directory", "src/x/../a.ts", "src/x/../a.ts"],
      ["a .. segment in the citation only", "src/x/../db.ts", "src/db.ts"],
      ["trailing whitespace in the citation only", "src/db.ts ", "src/db.ts"],
    ])("keeps \"file removed\" open on %s", async (_label, cited, own) => {
      unlinkSync(join(repo, "src/db.ts"));
      const result = await verify(fixed(cited, "file removed"), finding({ filePath: own }));
      expect(result.verdict).toBe("STILL_PRESENT");
      expect(result.confidence).toBe("LOW");
    });

    // src/db.ts holds the quote: only the citation is wrong.
    it.each([
      ["an absolute path", "/src/db.ts"],
      ["a .. segment under a missing directory", "src/x/../db.ts"],
      ["a .. segment back into the repository", "src/../src/db.ts"],
      ["a backslash", "src\\db.ts"],
    ])("keeps a quote open when the citation is %s", async (_label, cited) => {
      expectDowngraded(
        await verify(fixed(cited, "return db.query(\"SELECT * FROM t WHERE id = $1\",")),
        /not a file in the repository/
      );
    });
  });

  // The reasoning is stored and shown in the report: a rejected path is model
  // text, and it can be absolute or hold a secret.
  it.each([
    ["an absolute quote citation", () => join(base, "outside.ts"), "return db.query(", false],
    ["an absolute \"file removed\" citation", () => join(base, "gone.ts"), "file removed", true],
    ["a citation that holds a key", () => "sk-abcdefghijklmnop1234/db.ts", "return db.query(", false],
  ])("names no rejected path in the downgrade reason (%s)", async (_label, file, quote, own) => {
    const cited = file();
    const result = await verify(fixed(cited, quote), own ? finding({ filePath: cited }) : finding());
    expect(result.verdict).toBe("STILL_PRESENT");
    expect(result.reasoning).not.toContain(cited);
    expect(result.reasoning).not.toContain(base);
  });

  it("rescanFindings redacts a secret in the model's reasoning", async () => {
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        results: [
          { findingId: "f1", verdict: "STILL_PRESENT", confidence: "HIGH", reasoning: "The key sk-abcdefghijklmnop1234 is still in the code", evidence: { file: "keys/sk-abcdefghijklmnop1234.ts", quote: "KEY=1" } },
        ],
      }),
      tokensUsed: 10,
      inputTokens: 8,
      outputTokens: 2,
      model: "claude-sonnet-4-6",
      durationMs: 1,
    });

    const { results } = await rescanFindings([finding()], repo, { engine: "claude_api" });

    expect(results[0].reasoning).toBe("The key sk-***REDACTED*** is still in the code");
    expect(results[0].evidence?.file).toBe("keys/sk-***REDACTED***.ts");
  });

  // A checkout can change the cited path between the check and the read: the
  // file read is the one that was checked, or the citation counts as unproven.
  describe("a cited path that changes during the check", () => {
    const quote = "const safe = sanitize(x);";

    // Runs `swap` once, right after the cited path resolves.
    const swapAfterResolve = (cited: string, swap: () => void) => {
      let swapped = false;
      mockRealpath.mockImplementation(async (p: string) => {
        const resolved = realpathSync.native(p);
        if (!swapped && String(p).endsWith(cited)) {
          swapped = true;
          swap();
        }
        return resolved;
      });
    };

    it("does not read through a link put in place of the checked file", async () => {
      writeFileSync(join(repo, "src/plain.ts"), "const x = 1;\n");
      writeFileSync(join(base, "evil.ts"), `${quote}\n`);
      swapAfterResolve("src/plain.ts", () => {
        unlinkSync(join(repo, "src/plain.ts"));
        symlinkSync(join(base, "evil.ts"), join(repo, "src/plain.ts"));
      });

      const result = await verify(fixed("src/plain.ts", quote));

      expect(result.verdict).toBe("STILL_PRESENT");
    });

    it("does not read through a directory link put in place of a checked directory", async () => {
      mkdirSync(join(repo, "src/dir"));
      writeFileSync(join(repo, "src/dir/plain.ts"), "const x = 1;\n");
      mkdirSync(join(base, "evil"));
      writeFileSync(join(base, "evil/plain.ts"), `${quote}\n`);
      swapAfterResolve("src/dir/plain.ts", () => {
        renameSync(join(repo, "src/dir"), join(repo, "src/dir-old"));
        symlinkSync(join(base, "evil"), join(repo, "src/dir"));
      });

      const result = await verify(fixed("src/dir/plain.ts", quote));

      expect(result.verdict).toBe("STILL_PRESENT");
    });

    // The link is in place for the open only, and again for the path lookups
    // after the first one: a lookup after the open can see either state, so
    // only the handle can say which file it holds. Runs on the host's own
    // mechanism: /proc on Linux, an open that refuses every link on macOS.
    it("does not read through a directory swapped out for the open and back after it", async () => {
      mkdirSync(join(repo, "src/dir"));
      writeFileSync(join(repo, "src/dir/plain.ts"), "const x = 1;\n");
      mkdirSync(join(base, "evil"));
      writeFileSync(join(base, "evil/plain.ts"), `${quote}\n`);
      const swapOut = () => {
        renameSync(join(repo, "src/dir"), join(repo, "src/dir-old"));
        symlinkSync(join(base, "evil"), join(repo, "src/dir"));
      };
      const swapBack = () => {
        unlinkSync(join(repo, "src/dir"));
        renameSync(join(repo, "src/dir-old"), join(repo, "src/dir"));
      };
      const realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
      let opened = false;
      mockOpen.mockImplementationOnce(async (...args: Parameters<typeof realFs.open>) => {
        swapOut();
        try {
          return await realFs.open(...args);
        } finally {
          opened = true;
          swapBack();
        }
      });
      let swappedAgain = false;
      mockRealpath.mockImplementation(async (p: string) => {
        const resolved = realpathSync.native(p);
        if (opened && !swappedAgain) {
          swappedAgain = true;
          swapOut();
        }
        return resolved;
      });

      const result = await verify(fixed("src/dir/plain.ts", quote));

      expect(result.verdict).toBe("STILL_PRESENT");
    });
  });

  it("reads a file cited by many verdicts once, and keeps the result order", async () => {
    const results = [
      { ...fixed("src/db.ts", "export function find(id: string) {"), findingId: "f1" },
      { ...fixed("src/db.ts", "db.query(sql, params)"), findingId: "f2" },
      { ...fixed("./src/db.ts", "[id]);"), findingId: "f3" },
    ];
    const findings = ["f1", "f2", "f3"].map((id) => finding({ id }));

    const verified = await verifyFixedVerdicts(results, findings, repo);

    expect(verified.map((r) => [r.findingId, r.verdict])).toEqual([
      ["f1", "FIXED"],
      ["f2", "STILL_PRESENT"],
      ["f3", "FIXED"],
    ]);
    const readsOf = (mock: typeof mockOpen) =>
      mock.mock.calls.filter(([p]) => String(p).endsWith("src/db.ts")).length;
    expect(readsOf(mockReadFile) + readsOf(mockOpen)).toBe(1);
  });

  describe("an abort during the check", () => {
    it("reads no cited file once the signal is aborted, and rejects with its reason", async () => {
      const controller = new AbortController();
      const reason = new Error("lock lost");
      controller.abort(reason);

      await expect(
        verifyFixedVerdicts(
          [fixed("src/db.ts", "export function find")],
          [finding()],
          repo,
          controller.signal
        )
      ).rejects.toBe(reason);
      expect(mockOpen).not.toHaveBeenCalled();
      expect(mockReadFile).not.toHaveBeenCalled();
    });

    it("rescanFindings stops between cited files and rejects with the reason", async () => {
      writeFileSync(join(repo, "src/a.ts"), "const a = safe(1);\n");
      writeFileSync(join(repo, "src/b.ts"), "const b = safe(2);\n");
      const controller = new AbortController();
      const reason = new Error("lock lost");
      let verifying = false;
      mockSendPrompt.mockImplementation(async () => {
        verifying = true;
        return {
          content: JSON.stringify({
            results: [
              { findingId: "fa", verdict: "FIXED", confidence: "HIGH", reasoning: "ok", evidence: { file: "src/a.ts", quote: "const a = safe(1);" } },
              { findingId: "fb", verdict: "FIXED", confidence: "HIGH", reasoning: "ok", evidence: { file: "src/b.ts", quote: "const b = safe(2);" } },
            ],
          }),
          tokensUsed: 10,
          inputTokens: 8,
          outputTokens: 2,
          model: "claude-sonnet-4-6",
          durationMs: 1,
        };
      });
      const realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
      const readAfterAnswer: string[] = [];
      mockRealpath.mockImplementation(async (p: string) => {
        if (verifying) {
          readAfterAnswer.push(String(p));
          if (String(p).endsWith("src/a.ts")) controller.abort(reason);
        }
        return realFs.realpath(p);
      });

      await expect(
        rescanFindings(
          [finding({ id: "fa", filePath: "src/a.ts" }), finding({ id: "fb", filePath: "src/b.ts" })],
          repo,
          { engine: "claude_api", signal: controller.signal }
        )
      ).rejects.toBe(reason);
      expect(readAfterAnswer.some((p) => p.endsWith("src/b.ts"))).toBe(false);
    });
  });
});

// --- The OpenRouter price after a paid batch never discards the batch ---

describe("rescanFindings: an OpenRouter batch on a model with no price", () => {
  const UNKNOWN_MODEL = "vendor/unknown-model";
  // Conceptual (no file): the batch reads no repository file.
  const conceptual: FindingForRescan = {
    id: "f1",
    title: "Missing rate limit",
    description: "The login route has no rate limit",
    filePath: null,
    lineNumber: null,
    codeSnippet: null,
    suggestion: null,
    severity: "HIGH",
    findingRef: "H-01",
  };
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    // No cached price list, and the live /models list is down.
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
    fetchMock.mockRejectedValue(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        results: [
          { findingId: "f1", verdict: "PARTIALLY_FIXED", confidence: "HIGH", reasoning: "Only one route is limited" },
        ],
      }),
      tokensUsed: 500,
      inputTokens: 350,
      outputTokens: 150,
      model: UNKNOWN_MODEL,
      durationMs: 1000,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the verdicts and records the batch at the conservative price, flagged", async () => {
    const { results } = await rescanFindings([conceptual], "/repo", {
      engine: "openrouter",
      model: UNKNOWN_MODEL,
      keyConfig: { keySource: "managed" },
      usage: { userId: "user-1", projectId: "project-1", auditRunId: "run-1", trigger: "reconcile" },
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ findingId: "f1", verdict: "PARTIALLY_FIXED", confidence: "HIGH" });
    expect(results[0].failed).toBeUndefined();

    expect(mockRecordUsage).toHaveBeenCalledTimes(1);
    expect(mockRecordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "RECONCILE_RESCAN",
        model: UNKNOWN_MODEL,
        inputTokens: 350,
        outputTokens: 150,
        costUsdOverride: Number(estimateCost(FALLBACK_MODEL, 350, 150).toString()),
        metadata: { trigger: "reconcile", batch: 0, findingCount: 1, pricingFallback: true },
      })
    );
  });
});

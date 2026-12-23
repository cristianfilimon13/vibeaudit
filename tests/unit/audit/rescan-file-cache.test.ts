import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

const mockSendPrompt = vi.hoisted(() => vi.fn());
const mockReadFile = vi.hoisted(() => vi.fn());
const mockStat = vi.hoisted(() => vi.fn());
const mockRealpath = vi.hoisted(() => vi.fn());
const mockOpen = vi.hoisted(() => vi.fn());
// /proc as on Linux: it names the file of the last open. On macOS the open
// itself refuses links and the check never reads /proc.
const mockReadlink = vi.hoisted(() =>
  vi.fn<(path: string) => Promise<string>>(async () => String(mockOpen.mock.lastCall?.[0]))
);

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi.fn(async () => ({ engine: "claude_api" })),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: vi.fn(() => "claude-sonnet-4-6"),
}));

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: vi.fn(async (_system: string, _user: string, opts: { apiModel: string }) => {
    const response = await mockSendPrompt(_system, _user, opts);
    return { response, viaCli: false };
  }),
}));

vi.mock("@/lib/usage/record", () => ({
  recordUsage: vi.fn(),
}));

// validateEnv() throws in unit env; stub the rescan budget read. These calls omit
// budgetUsd, so the cap defaults to this value — irrelevant to the cache assertions
// (small fixtures never approach it).
vi.mock("@/lib/env", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/env")>()),
  validateEnv: () => ({ AUDIT_RECONCILE_RESCAN_BUDGET_USD: 0.5 }),
}));

vi.mock("fs/promises", () => ({
  default: {
    readFile: mockReadFile,
    stat: mockStat,
    realpath: mockRealpath,
    open: mockOpen,
    readlink: mockReadlink,
  },
  readFile: mockReadFile,
  stat: mockStat,
  realpath: mockRealpath,
  open: mockOpen,
  readlink: mockReadlink,
}));

import { rescanFindings, verifyFixedVerdicts } from "@/lib/audit/rescan";
import type { FindingForRescan, RescanResult } from "@/lib/audit/rescan";
import { log } from "@/lib/logger";

const SAME_FILE = "src/shared.ts";

const makeFinding = (id: string): FindingForRescan => ({
  id,
  title: `Finding ${id}`,
  description: "issue",
  filePath: SAME_FILE,
  lineNumber: 1,
  codeSnippet: null,
  suggestion: null,
  severity: "HIGH",
  findingRef: id,
});

describe("rescanFindings — per-run file-content cache (B15)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AUDIT_USE_CLI = "false";
    process.env.ANTHROPIC_API_KEY = "test-key";
    mockRealpath.mockImplementation(async (p) => String(p));
    mockStat.mockResolvedValue({ size: 50 } as ReturnType<typeof import("fs").statSync>);
    mockReadFile.mockResolvedValue("file content");
    mockSendPrompt.mockImplementation(async () => ({
      content: JSON.stringify({ results: [] }),
      tokensUsed: 100,
      inputTokens: 80,
      outputTokens: 20,
      model: "claude-sonnet-4-6",
      durationMs: 10,
    }));
  });

  it("reads a file shared across batches exactly once", async () => {
    // 11 findings on the same file → 2 batches (10 + 1). Without the cache the
    // file is read once per batch (2 reads); the cache collapses that to 1.
    const findings = Array.from({ length: 11 }, (_, i) => makeFinding(`f${i}`));

    await rescanFindings(findings, "/repo");

    // Two batches were sent (proves the split actually happened)...
    expect(mockSendPrompt).toHaveBeenCalledTimes(2);
    // ...but the shared file was read only once thanks to the per-run cache.
    expect(mockReadFile).toHaveBeenCalledTimes(1);
  });

  it("caches and reuses a [FILE TOO LARGE] block without re-stat-ing per batch", async () => {
    mockStat.mockResolvedValue({ size: 200_000 } as ReturnType<typeof import("fs").statSync>);
    const findings = Array.from({ length: 11 }, (_, i) => makeFinding(`f${i}`));

    await rescanFindings(findings, "/repo");

    expect(mockSendPrompt).toHaveBeenCalledTimes(2);
    // Oversize file: never read, and stat runs once (cached), not per batch.
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(mockStat).toHaveBeenCalledTimes(1);
    const userMessage = mockSendPrompt.mock.calls[0][1] as string;
    expect(userMessage).toContain("FILE TOO LARGE");
  });

  it("skips a path that resolves to a sibling of the repo root (MIN-9 path traversal)", async () => {
    // realpath escapes `/repo` to the sibling `/repo-evil`. A bare
    // startsWith("/repo") would accept it; the separator-aware guard rejects it.
    mockRealpath.mockImplementation(async (p) =>
      String(p) === "/repo" ? "/repo" : "/repo-evil/secret.ts"
    );
    // Two findings → skips the single-finding neighbor path (which reads the file
    // directly) so we exercise getFileBlock's repo-boundary guard in isolation.
    const findings = [makeFinding("f0"), makeFinding("f1")];

    await rescanFindings(findings, "/repo");

    // Escaped path is never read; the batch still goes out (with an empty block).
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(mockSendPrompt).toHaveBeenCalledTimes(1);
  });

  it("does not construct the cache or read files on the CLI path", async () => {
    process.env.AUDIT_USE_CLI = "true";
    const findings = [makeFinding("f0")];

    await rescanFindings(findings, "/repo", { engine: "claude_cli" });

    // CLI reads files agentically — the non-CLI cache path is skipped entirely.
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it("group-by-file reordering preserves the per-finding verdict mapping", async () => {
    // Findings are interleaved across two files in input order; group-by-file
    // sorts them, but verdicts are keyed by findingId so every finding must still
    // come back with its own verdict, none dropped or swapped.
    const findings: FindingForRescan[] = [
      { ...makeFinding("f0"), filePath: "src/b.ts" },
      { ...makeFinding("f1"), filePath: "src/a.ts" },
      { ...makeFinding("f2"), filePath: "src/b.ts" },
      { ...makeFinding("f3"), filePath: "src/a.ts" },
    ];
    // A FIXED verdict is checked against the cited file: it cites a regular file
    // and a quote the file holds.
    mockStat.mockResolvedValue({ size: 50, isFile: () => true });
    // The citation is read through one file handle.
    const cited = Buffer.from("file content");
    mockOpen.mockResolvedValue({
      stat: async () => ({ isFile: () => true, size: cited.length }),
      read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
        bytesRead: cited.copy(buffer, offset, position, position + length),
      }),
      close: async () => undefined,
    });
    const verdictById: Record<string, string> = {
      f0: "FIXED",
      f1: "STILL_PRESENT",
      f2: "PARTIALLY_FIXED",
      f3: "STILL_PRESENT",
    };
    // Single batch (4 ≤ BATCH_SIZE): echo a verdict for every finding id.
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        results: Object.entries(verdictById).map(([findingId, verdict]) => ({
          findingId,
          verdict,
          confidence: "HIGH",
          reasoning: "x",
          evidence: verdict === "FIXED" ? { file: "src/b.ts", quote: "file content" } : null,
        })),
      }),
      tokensUsed: 100,
      inputTokens: 80,
      outputTokens: 20,
      model: "claude-sonnet-4-6",
      durationMs: 10,
    });

    const run = await rescanFindings(findings, "/repo");

    const got = Object.fromEntries(run.results.map((r) => [r.findingId, r.verdict]));
    expect(got).toEqual(verdictById);
    // Both files read once each for the context — no duplication from the
    // reordering — plus one open of src/b.ts that checks the FIXED citation.
    expect(mockReadFile).toHaveBeenCalledTimes(2);
    expect(mockOpen).toHaveBeenCalledTimes(1);
    expect(mockOpen).toHaveBeenCalledWith("/repo/src/b.ts", expect.any(Number));
  });

  it("checks every citation of a file before it reads the next file, and reads each file once", async () => {
    // Citations interleave two files. A downgrade is logged when its citation is
    // decided. A file read before the citations of the previous file are decided
    // means the previous file's text is still held; checked file by file, only
    // one file's text is held at a time.
    const contents: Record<string, string> = {
      "/repo/src/a.ts": "const a = safe(1);",
      "/repo/src/b.ts": "const b = safe(2);",
    };
    mockStat.mockResolvedValue({ size: 50, isFile: () => true });
    mockOpen.mockImplementation(async (path: string) => {
      const bytes = Buffer.from(contents[path]);
      return {
        stat: async () => ({ isFile: () => true, size: bytes.length }),
        read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
          bytesRead: bytes.copy(buffer, offset, position, position + length),
        }),
        close: async () => undefined,
      };
    });
    const cite = (findingId: string, file: string, quote: string): RescanResult => ({
      findingId,
      verdict: "FIXED",
      confidence: "HIGH",
      reasoning: "fixed",
      evidence: { file, quote },
    });
    const results = [
      cite("a1", "src/a.ts", "const a = safe(1);"),
      cite("b1", "src/b.ts", "const b = safe(2);"),
      cite("a2", "src/a.ts", "not in a"),
      cite("b2", "src/b.ts", "not in b"),
    ];

    const verified = await verifyFixedVerdicts(
      results,
      ["a1", "b1", "a2", "b2"].map((id) => ({ ...makeFinding(id), filePath: "src/a.ts" })),
      "/repo"
    );

    expect(verified.map((r) => [r.findingId, r.verdict])).toEqual([
      ["a1", "FIXED"],
      ["b1", "FIXED"],
      ["a2", "STILL_PRESENT"],
      ["b2", "STILL_PRESENT"],
    ]);
    // The global call order of the open and the downgrade log.
    const openedAt = (path: string) =>
      mockOpen.mock.invocationCallOrder[mockOpen.mock.calls.findIndex(([p]) => p === path)];
    const warn = vi.mocked(log.warn);
    const downgradedAt = (findingId: string) =>
      warn.mock.invocationCallOrder[
        warn.mock.calls.findIndex(([, meta]) => (meta as { findingId?: string } | undefined)?.findingId === findingId)
      ];
    expect(mockOpen).toHaveBeenCalledTimes(2);
    expect(openedAt("/repo/src/a.ts")).toBeLessThan(downgradedAt("a2"));
    expect(downgradedAt("a2")).toBeLessThan(openedAt("/repo/src/b.ts"));
    expect(openedAt("/repo/src/b.ts")).toBeLessThan(downgradedAt("b2"));
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

const mockSendPrompt = vi.hoisted(() => vi.fn());
const mockRecordUsage = vi.hoisted(() => vi.fn());
const mockReadFile = vi.hoisted(() => vi.fn());
const mockStat = vi.hoisted(() => vi.fn());
const mockRealpath = vi.hoisted(() => vi.fn());
const mockReaddir = vi.hoisted(() => vi.fn());
const mockQueryGraphStore = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi.fn(async () => ({ engine: "claude_api" })),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: vi.fn(() => "claude-sonnet-4-6"),
}));

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: vi.fn(async (systemPrompt: string, userPrompt: string, opts: { apiModel: string; apiTimeoutMs?: number }) => {
    const response = await mockSendPrompt(systemPrompt, userPrompt, { timeoutMs: opts.apiTimeoutMs, model: opts.apiModel });
    return { response, viaCli: false };
  }),
}));

vi.mock("@/lib/usage/record", () => ({ recordUsage: mockRecordUsage }));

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
  default: { readFile: mockReadFile, stat: mockStat, realpath: mockRealpath, readdir: mockReaddir },
  readFile: mockReadFile,
  stat: mockStat,
  realpath: mockRealpath,
  readdir: mockReaddir,
}));

// validateEnv() throws in unit env; stub the rescan budget read. Calls omit
// budgetUsd → this default applies, large enough that single-finding fixtures
// never trip the cap.
vi.mock("@/lib/env", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/env")>()),
  validateEnv: () => ({ AUDIT_RECONCILE_RESCAN_BUDGET_USD: 0.5 }),
}));

import { rescanFindings } from "@/lib/audit/rescan";
import type { FindingForRescan } from "@/lib/audit/rescan";

const FLAGGED = "src/lib/is-localhost.ts";
// The project's graph store, outside the repository.
const GRAPH_DB_PATH = "/clones/graphs/project-1/graph.sqlite";
const WITH_GRAPH = { graphDbPath: GRAPH_DB_PATH };

const makeFinding = (overrides?: Partial<FindingForRescan>): FindingForRescan => ({
  id: "f1",
  title: "Host trust",
  description: "Localhost trust at call-sites",
  filePath: FLAGGED,
  lineNumber: 1,
  codeSnippet: "isAllowedHost(host)",
  suggestion: "Validate host",
  severity: "LOW",
  findingRef: "L-04",
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUDIT_USE_CLI = "false";
  process.env.ANTHROPIC_API_KEY = "test-key";

  mockSendPrompt.mockResolvedValue({
    content: JSON.stringify({
      results: [{ findingId: "f1", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "x" }],
    }),
    tokensUsed: 100,
    inputTokens: 80,
    outputTokens: 20,
    model: "claude-sonnet-4-6",
    durationMs: 100,
  });

  mockRealpath.mockImplementation(async (p) => String(p));
  mockStat.mockResolvedValue({ size: 100 } as ReturnType<typeof import("fs").statSync>);
  // Flagged file exports the primary symbol; everything else is a generic caller.
  mockReadFile.mockImplementation(async (p) => {
    const s = String(p);
    if (s.includes("is-localhost")) return "export function isAllowedHost(h) {\n  return true;\n}";
    return "// caller\nisAllowedHost(host);";
  });
});

const lastUserMessage = (): string => String(mockSendPrompt.mock.calls[0][1]);

describe("rescanFindings cross-file neighbor context", () => {
  it("includes a graph call-site as a possible fix location for a single finding", async () => {
    mockQueryGraphStore.mockResolvedValue({
      rows: [{ file: "src/app/api/runs/route.ts" }],
      truncated: false,
    });

    await rescanFindings([makeFinding()], "/repo", WITH_GRAPH);

    expect(mockQueryGraphStore).toHaveBeenCalledWith(GRAPH_DB_PATH, {
      action: "callers_of",
      args: { symbol: "src/lib/is-localhost.ts:isAllowedHost", limit: 5 },
    });
    const msg = lastUserMessage();
    expect(msg).toContain("Possible fix locations");
    expect(msg).toContain("src/app/api/runs/route.ts");
  });

  it("does NOT expand neighbors for multi-finding (bulk/reconcile) re-checks", async () => {
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        results: [
          { findingId: "f1", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "x" },
          { findingId: "f2", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "y" },
        ],
      }),
      tokensUsed: 100,
      inputTokens: 80,
      outputTokens: 20,
      model: "claude-sonnet-4-6",
      durationMs: 100,
    });

    await rescanFindings(
      [makeFinding(), makeFinding({ id: "f2", findingRef: "L-05" })],
      "/repo",
      WITH_GRAPH
    );

    expect(mockQueryGraphStore).not.toHaveBeenCalled();
    expect(lastUserMessage()).not.toContain("Possible fix locations");
  });

  it("falls back to directory siblings when the graph DB is absent", async () => {
    mockQueryGraphStore.mockRejectedValue(new FakeGraphDbNotFoundError());
    mockReaddir.mockResolvedValue([
      { name: "is-localhost.ts", isFile: () => true },
      { name: "host-utils.ts", isFile: () => true },
      { name: "index.ts", isFile: () => true },
      { name: "is-localhost.test.ts", isFile: () => true },
    ]);

    await rescanFindings([makeFinding()], "/repo", WITH_GRAPH);

    const msg = lastUserMessage();
    expect(msg).toContain("src/lib/host-utils.ts"); // sibling included
    expect(msg).not.toContain("index.ts"); // index excluded
    expect(msg).not.toContain("is-localhost.test.ts"); // test excluded
  });

  it("never includes more than 2 neighbor files", async () => {
    mockQueryGraphStore.mockResolvedValue({
      rows: [
        { file: "a/one.ts" },
        { file: "a/two.ts" },
        { file: "a/three.ts" },
        { file: "a/four.ts" },
      ],
      truncated: true,
    });

    await rescanFindings([makeFinding()], "/repo", WITH_GRAPH);

    const msg = lastUserMessage();
    const section = msg.slice(msg.indexOf("Possible fix locations"));
    const count = (section.match(/^- /gm) ?? []).length;
    expect(count).toBe(2);
  });

  it("adds no neighbors when the flagged path escapes the repo root", async () => {
    // realpath resolves the flagged file outside the repo → containment guard trips.
    mockRealpath.mockImplementation(async (p) => (String(p) === "/repo" ? "/repo" : "/etc/evil"));
    mockReaddir.mockResolvedValue([{ name: "passwd", isFile: () => true }]);

    await rescanFindings([makeFinding({ filePath: "../../../etc/evil.ts" })], "/repo", WITH_GRAPH);

    expect(mockQueryGraphStore).not.toHaveBeenCalled();
    expect(lastUserMessage()).not.toContain("Possible fix locations");
  });

  it("does not throw and adds no neighbors for a conceptual finding (null filePath)", async () => {
    const finding = makeFinding({ filePath: null, lineNumber: null, codeSnippet: null });

    const { results } = await rescanFindings([finding], "/repo", WITH_GRAPH);

    expect(results).toHaveLength(1);
    expect(mockQueryGraphStore).not.toHaveBeenCalled();
    const msg = lastUserMessage();
    expect(msg).toContain("conceptual/architectural");
    expect(msg).not.toContain("Possible fix locations");
  });
});

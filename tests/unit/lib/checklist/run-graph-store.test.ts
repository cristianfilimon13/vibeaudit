/**
 * The compiled run counts a graph element source from the run's graph only.
 * A run with no graph (indexing off, the graph skipped, no graph) has
 * `graphDbPath: null`: a store left on disk by an earlier index never drives
 * the expected count.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  persistCheckResult: vi.fn(),
  persistCompiledDomain: vi.fn(),
  persistObservations: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { checkResult: { findMany: (...args: unknown[]) => mocks.findMany(...args) } },
}));
vi.mock("@/lib/checklist/run/persist", () => ({
  persistCheckResult: (...args: unknown[]) => mocks.persistCheckResult(...args),
  persistCompiledDomain: (...args: unknown[]) => mocks.persistCompiledDomain(...args),
  persistObservations: (...args: unknown[]) => mocks.persistObservations(...args),
}));

import { AuditDomain } from "@/generated/prisma";
import { getGraphStoreDbPath } from "@/lib/audit/graph/paths";
import { openGraphDb } from "@/lib/audit/graph/sqlite";
import { runCompiledDomain, type ChecklistRunContext } from "@/lib/checklist/run";
import type { PreparedItem } from "@/lib/checklist/run/prepare";

const PROJECT_ID = "proj-run-graph";

let cloneBase: string;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.findMany.mockResolvedValue([]);
  cloneBase = await mkdtemp(join(tmpdir(), "vibeaudit-run-graph-"));
  vi.stubEnv("CLONE_BASE_DIR", cloneBase);
  // A store from an earlier index: two functions under src/.
  const db = await openGraphDb(PROJECT_ID);
  try {
    for (const [file, name] of [
      ["src/a.ts", "alpha"],
      ["src/b.ts", "beta"],
    ]) {
      const fileId = Number(
        db.prepare("INSERT INTO files (path, language, loc, is_test) VALUES (?, 'typescript', 10, 0)").run(file)
          .lastInsertRowid
      );
      db.prepare(
        "INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, 'function', 1, 5, 1)"
      ).run(fileId, name);
    }
  } finally {
    db.close();
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cloneBase, { recursive: true, force: true });
});

const item: PreparedItem = {
  id: "item-1",
  checkKey: "SEC-FN-1",
  domain: AuditDomain.SECURITY,
  intent: "every function is checked",
  criterion: "each function is checked",
  severity: "MEDIUM",
  class: "COMPILED",
  standardRefs: [],
  position: 1,
  question: null,
  ruleYaml: null,
  inventoryRuleId: null,
  violationRuleId: null,
  elementSource: { kind: "graph", symbolKind: "function", pathGlob: "src/**", countAtCompile: 2 },
  contentHash: "hash-1",
  disposition: "run",
  compiledDomain: AuditDomain.SECURITY,
};

function context(graphDbPath: string | null): ChecklistRunContext {
  return {
    status: "ready",
    auditRunId: "run-1",
    projectId: PROJECT_ID,
    checklistRunId: "checklist-run-1",
    startedAt: new Date(),
    now: new Date(),
    versionId: "version-1",
    checklistVersion: 1,
    catalogVersion: 1,
    compileSummary: null,
    compiledDomains: new Set([AuditDomain.SECURITY]),
    items: [item],
    repoPath: cloneBase,
    files: ["src/a.ts", "src/b.ts"],
    graphDbPath,
    excludedItems: new Map(),
    matchesByRule: new Map(),
    fileIssues: new Map(),
    lines: {} as ChecklistRunContext["lines"],
    judge: {} as ChecklistRunContext["judge"],
    exemptions: new Map(),
    previousFails: new Map(),
  };
}

async function expectedCount(graphDbPath: string | null): Promise<unknown> {
  await runCompiledDomain(context(graphDbPath), { id: "prompt-1", domain: AuditDomain.SECURITY });
  expect(mocks.persistCheckResult).toHaveBeenCalledTimes(1);
  return mocks.persistCheckResult.mock.calls[0][0].elementsExpected;
}

describe("runCompiledDomain — the graph element source", () => {
  it("counts nothing from a store left on disk when the run has no graph", async () => {
    await expect(expectedCount(null)).resolves.toBeNull();
  });

  it("counts the run's graph when the run has one", async () => {
    await expect(expectedCount(getGraphStoreDbPath(PROJECT_ID))).resolves.toBe(2);
  });
});

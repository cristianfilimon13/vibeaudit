import { AuditDomain, FindingSeverity } from "@/generated/prisma";
import { describe, expect, it, vi, beforeEach } from "vitest";

const mockStaticAnalyzerRunCreate = vi.hoisted(() => vi.fn());
const mockStaticAnalyzerRunUpdate = vi.hoisted(() => vi.fn());
const mockFindingFindFirst = vi.hoisted(() => vi.fn());
const mockFindingCreate = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => {
  const prisma = {
    staticAnalyzerRun: {
      create: (...args: unknown[]) => mockStaticAnalyzerRunCreate(...args),
      update: (...args: unknown[]) => mockStaticAnalyzerRunUpdate(...args),
    },
    finding: {
      findFirst: (...args: unknown[]) => mockFindingFindFirst(...args),
      create: (...args: unknown[]) => mockFindingCreate(...args),
      count: (...args: unknown[]) => mockFindingCount(...args),
    },
    $queryRaw: async () => [],
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return { prisma };
});

import {
  createStaticFindingFingerprint,
  findingsForDomain,
  persistStaticFindingsForResult,
  prepareStaticFindingRows,
  runStaticAnalyzers,
  STATIC_ANALYZER_EVIDENCE_MAX_CHARS,
  staticAnalyzersEnabled,
  type StaticAnalyzerDefinition,
  type StaticAnalyzerFinding,
  type StaticAnalyzerReport,
} from "@/lib/audit/static-analyzers";

function makeFinding(overrides: Partial<StaticAnalyzerFinding> = {}) {
  const withoutFingerprint = {
    analyzerId: "unit.readonly",
    analyzerVersion: "1",
    ruleId: "unit.rule",
    domain: AuditDomain.TESTING,
    severity: FindingSeverity.MEDIUM,
    category: "Unit",
    title: "Static finding",
    description: "A deterministic finding.",
    filePath: "package.json",
    suggestion: "Fix it.",
    confidence: "high" as const,
    evidence: ["unit evidence"],
    ...overrides,
  };
  return {
    ...withoutFingerprint,
    fingerprint: createStaticFindingFingerprint(withoutFingerprint),
  };
}

describe("static analyzer runner and persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStaticAnalyzerRunCreate.mockResolvedValue({ id: "sar-1" });
    mockFindingFindFirst.mockResolvedValue(null);
    mockFindingCreate.mockResolvedValue({ id: "finding-1" });
    mockFindingCount.mockResolvedValue(1);
    mockStaticAnalyzerRunUpdate.mockResolvedValue({ id: "sar-1" });
  });

  it("can be disabled with AUDIT_STATIC_ANALYZERS_ENABLED=false", () => {
    expect(
      staticAnalyzersEnabled({ AUDIT_STATIC_ANALYZERS_ENABLED: "false" })
    ).toBe(false);
    expect(staticAnalyzersEnabled({ AUDIT_STATIC_ANALYZERS_ENABLED: "true" })).toBe(
      true
    );
  });

  it("runs analyzers, writes telemetry rows, and attaches analyzer run ids", async () => {
    const finding = makeFinding();
    const analyzer: StaticAnalyzerDefinition = {
      id: "unit.readonly",
      version: "1",
      name: "Unit analyzer",
      domains: [AuditDomain.TESTING],
      analyze: vi.fn().mockResolvedValue({
        analyzerId: "unit.readonly",
        analyzerVersion: "1",
        findings: [finding],
        diagnostics: [],
        summary: { ok: true, details: [{ message: "Found sk-test-analyzer-summary" }] },
      }),
    };

    const report = await runStaticAnalyzers(
      { repoPath: "/repo", auditRunId: "run-1" },
      { analyzers: [analyzer] }
    );

    expect(report.findings).toEqual([finding]);
    expect(report.results[0]).toMatchObject({ analyzerRunId: "sar-1" });
    expect(mockStaticAnalyzerRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          auditRunId: "run-1",
          analyzerId: "unit.readonly",
          status: "COMPLETED",
          findingsCreated: 1,
          summary: { ok: true, details: [{ message: "Found sk-***REDACTED***" }] },
        }),
      })
    );
  });

  it("stores only the public failure for a broken analyzer", async () => {
    const analyzer: StaticAnalyzerDefinition = {
      id: "unit.broken",
      version: "1",
      name: "Broken analyzer",
      domains: [AuditDomain.TESTING],
      analyze: vi.fn().mockRejectedValue(new Error("Cannot read /srv/private/repo sk-test-analyzer")),
    };

    await runStaticAnalyzers(
      { repoPath: "/repo", auditRunId: "run-1" },
      { analyzers: [analyzer] }
    );

    expect(mockStaticAnalyzerRunCreate.mock.calls[0][0].data).toMatchObject({
      status: "FAILED",
      errorMessage: "Static analysis failed. The details are in the server log (run run-1).",
    });
  });

  it("persists static findings idempotently and updates analyzer run counts", async () => {
    const finding = makeFinding();
    const report: StaticAnalyzerReport = {
      findings: [finding],
      diagnostics: [],
      results: [
        {
          analyzerId: "unit.readonly",
          analyzerVersion: "1",
          analyzerRunId: "sar-1",
          findings: [finding],
          diagnostics: [],
        },
      ],
    };

    await expect(
      persistStaticFindingsForResult("result-1", prepareStaticFindingRows([finding], report))
    ).resolves.toBe(1);

    expect(mockFindingFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          auditResultId: "result-1",
          source: "STATIC_ANALYZER",
          fingerprint: finding.fingerprint,
          deletedAt: null,
        },
      })
    );
    expect(mockFindingCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          source: "STATIC_ANALYZER",
          analyzerRunId: "sar-1",
          fingerprint: finding.fingerprint,
        }),
      })
    );
    expect(mockStaticAnalyzerRunUpdate).toHaveBeenCalledWith({
      where: { id: "sar-1" },
      data: { findingsCreated: 1 },
    });
  });

  it("stores the analyzer's category on the persisted finding", async () => {
    const finding = makeFinding({ category: "Dependency hygiene" });

    await expect(
      persistStaticFindingsForResult("result-1", prepareStaticFindingRows([finding]))
    ).resolves.toBe(1);

    expect(mockFindingCreate.mock.calls[0][0].data.category).toBe("Dependency hygiene");
  });

  it("returns no findings for a missing report, and only the domain's findings otherwise", () => {
    expect(findingsForDomain(null, AuditDomain.TESTING)).toEqual([]);
    expect(findingsForDomain(undefined, AuditDomain.TESTING)).toEqual([]);

    const testing = makeFinding({ domain: AuditDomain.TESTING });
    const security = makeFinding({ domain: AuditDomain.SECURITY, ruleId: "unit.security" });
    const report: StaticAnalyzerReport = {
      findings: [testing, security],
      diagnostics: [],
      results: [],
    };

    expect(findingsForDomain(report, AuditDomain.SECURITY)).toEqual([security]);
  });

  it("skips duplicate static findings", async () => {
    const finding = makeFinding();
    mockFindingFindFirst.mockResolvedValue({ id: "existing" });

    await expect(
      persistStaticFindingsForResult("result-1", prepareStaticFindingRows([finding]))
    ).resolves.toBe(0);

    expect(mockFindingCreate).not.toHaveBeenCalled();
    expect(mockStaticAnalyzerRunUpdate).not.toHaveBeenCalled();
  });

  it("omits a sensitive path even when no other field needs redaction", () => {
    const [row] = prepareStaticFindingRows([
      makeFinding({ filePath: ".github/workflows/sk_live_FAKE.yml" }),
    ]);
    expect(row).toMatchObject({
      filePath: null, redactionApplied: true,
      sourceMetadata: { pathRedacted: true, pathDigest: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(JSON.stringify(row)).not.toContain("sk_live_FAKE");
  });

  it("redacts secrets in static finding text before persisting", async () => {
    const finding = makeFinding({
      description: "Hardcoded key ghp_abcd1234efgh5678 in source.",
      codeSnippet: "DATABASE_URL=postgres://app_user:hunter2@db.internal:5432/app",
      suggestion: "Move PRIVATE_KEY=absolutely-private to a secret store.",
    });

    await expect(
      persistStaticFindingsForResult("result-1", prepareStaticFindingRows([finding]))
    ).resolves.toBe(1);

    const data = mockFindingCreate.mock.calls[0][0].data;
    expect(data.description).toContain("ghp_***REDACTED***");
    expect(data.description).not.toContain("abcd1234efgh5678");
    expect(data.codeSnippet).toContain("postgres://***REDACTED***@***REDACTED***");
    expect(data.codeSnippet).not.toContain("app_user");
    expect(data.suggestion).toContain("PRIVATE_KEY=***REDACTED***");
    expect(data.suggestion).not.toContain("absolutely-private");
    expect(data.redactionApplied).toBe(true);
  });

  it("redacts secrets in static finding title + sourceMetadata.evidence/raw", async () => {
    const finding = makeFinding({
      title: "Hardcoded ghp_abcd1234efgh5678 detected",
      description: "A clean description.",
      evidence: ["line 4: const key = 'ghp_abcd1234efgh5678'"],
      raw: { matchedLine: "API_KEY=supersecretvalue", file: "config.ts" },
    });

    await expect(
      persistStaticFindingsForResult("result-1", prepareStaticFindingRows([finding]))
    ).resolves.toBe(1);

    const data = mockFindingCreate.mock.calls[0][0].data;
    expect(data.title).toContain("ghp_***REDACTED***");
    expect(data.title).not.toContain("abcd1234efgh5678");

    const evidence = data.sourceMetadata.evidence as string[];
    expect(evidence[0]).toContain("ghp_***REDACTED***");
    expect(evidence[0]).not.toContain("abcd1234efgh5678");

    const raw = data.sourceMetadata.raw as { matchedLine: string };
    expect(raw.matchedLine).toContain("API_KEY=***REDACTED***");
    expect(raw.matchedLine).not.toContain("supersecretvalue");

    expect(data.redactionApplied).toBe(true);
  });

  it("stores a 20 000-character evidence entry at 8 000 characters, cut after redaction", async () => {
    // The connection string starts just before the cap. Cut first, its
    // userinfo would lose the `@` and slip past the redaction half-written.
    const head = `${"x".repeat(STATIC_ANALYZER_EVIDENCE_MAX_CHARS - 26)} `;
    const secret = "postgres://admin_user:hunter2pass@db.internal:5432/app";
    const entry = `${head}${secret} ${"y".repeat(20_000 - head.length - secret.length - 1)}`;
    expect(entry).toHaveLength(20_000);
    const finding = makeFinding({ evidence: [entry] });

    await expect(
      persistStaticFindingsForResult("result-1", prepareStaticFindingRows([finding]))
    ).resolves.toBe(1);

    const data = mockFindingCreate.mock.calls[0][0].data;
    const evidence = data.sourceMetadata.evidence as string[];
    expect(evidence[0]).toHaveLength(STATIC_ANALYZER_EVIDENCE_MAX_CHARS);
    expect(evidence[0]).toBe(`${head}postgres://***REDACTED***`);
    expect(evidence[0]).not.toContain("admin_user");
    expect(data.redactionApplied).toBe(true);
  });
});

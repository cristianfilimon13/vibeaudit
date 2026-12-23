import { readFile } from "fs/promises";
import { describe, expect, it } from "vitest";

describe("static analyzer Prisma schema", () => {
  it("defines static analyzer finding source and telemetry relations", async () => {
    const schema = await readFile("prisma/schema.prisma", "utf8");

    expect(schema).toContain("enum FindingSource");
    expect(schema).toContain("STATIC_ANALYZER");
    expect(schema).toContain("model StaticAnalyzerRun");
    expect(schema).toContain("staticAnalyzerRuns StaticAnalyzerRun[]");
    expect(schema).toMatch(/source\s+FindingSource\s+@default\(LLM\)/);
    expect(schema).toMatch(/sourceMetadata\s+Json\?/);
    // fingerprint is NOT NULL (surrogate computed at persist).
    expect(schema).toMatch(/fingerprint\s+String(?!\?)/);
    expect(schema).toMatch(/analyzerRunId\s+String\?/);
    expect(schema).toContain(
      "analyzerRun  StaticAnalyzerRun? @relation(fields: [analyzerRunId], references: [id], onDelete: SetNull)"
    );
    // The plain @@unique was replaced by the raw-SQL partial unique index
    // findings_live_fingerprint_key (live rows only); Prisma can't express the WHERE.
    // Match only a real directive line (leading whitespace + @@unique), not the doc
    // comments that still reference the dropped constraint by name.
    expect(schema).not.toMatch(
      /^\s*@@unique\(\[auditResultId, source, fingerprint\]\)/m
    );
    expect(schema).toContain("findings_live_fingerprint_key");
  });
});

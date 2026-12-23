import { FindingSource, Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { redactJsonDeep } from "../redact-json";
import { redactedPathMetadata } from "../fingerprint";
import { redactSecrets, redactThenCap } from "../secret-redaction";
import {
  STATIC_ANALYZER_EVIDENCE_MAX_CHARS,
  type StaticAnalyzerFinding,
  type StaticAnalyzerReport,
} from "./types";

/** Prepare text and nested evidence before the domain transaction starts. */
export function prepareStaticFindingRows(
  findings: StaticAnalyzerFinding[],
  report?: StaticAnalyzerReport | null
) {
  const analyzerRunIds = new Map(
    (report?.results ?? [])
      .filter((result) => result.analyzerRunId)
      .map((result) => [result.analyzerId, result.analyzerRunId!])
  );
  return findings.map((finding) => {
    const title = redactSecrets(finding.title);
    const pathMetadata = redactedPathMetadata(finding.filePath);
    const description = redactSecrets(finding.description);
    const codeSnippet = redactSecrets(finding.codeSnippet);
    const suggestion = redactSecrets(finding.suggestion);
    const evidence = redactEvidenceEntries(finding.evidence);
    const rawRedaction = redactJsonDeep(toJsonSafe(finding.raw));

    const sourceMetadata: Prisma.InputJsonValue = {
      ...pathMetadata,
      analyzerId: finding.analyzerId,
      analyzerVersion: finding.analyzerVersion,
      ruleId: finding.ruleId,
      confidence: finding.confidence,
      evidence: evidence.value,
      raw: rawRedaction.value as Prisma.InputJsonValue | null,
    };

    return {
      severity: finding.severity,
      source: FindingSource.STATIC_ANALYZER,
      category: finding.category,
      title: title.value ?? finding.title,
      description: description.value ?? finding.description,
      filePath: pathMetadata ? null : finding.filePath,
      lineNumber: finding.lineNumber,
      codeSnippet: codeSnippet.value,
      suggestion: suggestion.value,
      findingRef: `${finding.analyzerId}:${finding.ruleId}`,
      fingerprint: finding.fingerprint,
      analyzerRunId: analyzerRunIds.get(finding.analyzerId),
      sourceMetadata,
      redactionApplied:
        !!pathMetadata ||
        title.changed ||
        description.changed ||
        codeSnippet.changed ||
        suggestion.changed ||
        evidence.changed ||
        rawRedaction.changed,
    } satisfies Omit<Prisma.FindingUncheckedCreateInput, "auditResultId">;
  });
}

export async function persistStaticFindingsForResult(
  auditResultId: string,
  rows: ReturnType<typeof prepareStaticFindingRows>,
  client: Prisma.TransactionClient = prisma
): Promise<number> {
  const touchedRunIds = new Set<string>();
  let createdCount = 0;

  for (const row of rows) {
    // The live-only partial index has no Prisma compound findUnique key.
    const existing = await client.finding.findFirst({
      where: {
        auditResultId,
        source: row.source,
        fingerprint: row.fingerprint,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (existing) continue;

    await client.finding.create({ data: { ...row, auditResultId } });
    if (row.analyzerRunId) touchedRunIds.add(row.analyzerRunId);
    createdCount += 1;
  }

  if (touchedRunIds.size > 0) {
    // A writer without a transaction (a failed domain's placeholder) counts in
    // a short one, so it takes the same lock as the parallel domain transactions.
    if (client === prisma) await prisma.$transaction((tx) => recountAnalyzerRuns(tx, touchedRunIds));
    else await recountAnalyzerRuns(client, touchedRunIds);
  }

  return createdCount;
}

async function recountAnalyzerRuns(tx: Prisma.TransactionClient, analyzerRunIds: Set<string>) {
  // Parallel writers can share an analyzer run. Lock its row before counting
  // so each writer sees the findings from earlier commits.
  // This lock permits the foreign key locks taken by finding inserts.
  await tx.$queryRaw`
    SELECT "id"
    FROM "static_analyzer_runs"
    WHERE "id" IN (${Prisma.join([...analyzerRunIds])})
    ORDER BY "id"
    FOR NO KEY UPDATE
  `;

  for (const analyzerRunId of analyzerRunIds) {
    const count = await tx.finding.count({
      where: {
        analyzerRunId,
        source: FindingSource.STATIC_ANALYZER,
        deletedAt: null, // Count only live findings toward findingsCreated
      },
    });
    await tx.staticAnalyzerRun.update({
      where: { id: analyzerRunId },
      data: { findingsCreated: count },
    });
  }
}

function toJsonSafe(value: unknown): Prisma.InputJsonValue | null {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

/**
 * Redacts each evidence entry, then caps it at STATIC_ANALYZER_EVIDENCE_MAX_CHARS.
 * `changed` reports a redaction inside the stored part: the stored entry
 * differs from a plain cut of the raw one only where a secret was masked.
 */
export function redactEvidenceEntries(values: string[]): { value: string[]; changed: boolean } {
  let changed = false;
  const next = values.map((entry) => {
    const stored = redactThenCap(entry, STATIC_ANALYZER_EVIDENCE_MAX_CHARS);
    if (stored !== entry.slice(0, STATIC_ANALYZER_EVIDENCE_MAX_CHARS)) changed = true;
    return stored;
  });
  return { value: next, changed };
}

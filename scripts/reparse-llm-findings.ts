/**
 * Parse the stored report (`markdownRaw`) of every live audit result again, and
 * insert the LLM findings that the first import lost. This is the only recovery
 * path for an old report (ADR-50).
 *
 * The rows are built as in the import: the same redaction, the same identity
 * (ID, title and file) and the same fingerprints (ADR-49). A finding that is
 * already stored is skipped, also when its row was deleted, triaged or changed
 * by the refinement. A stored row stands for one finding of the report, not more.
 *
 * Purely additive: it never updates or deletes a row, and it does not score the
 * result again. An unexpected collision stops the script with an error. The rows
 * of the results before it stay, and a new run continues from there.
 *
 * Usage:
 *   npx tsx scripts/reparse-llm-findings.ts           # dry-run (default)
 *   npx tsx scripts/reparse-llm-findings.ts --apply   # actually insert
 */

import "dotenv/config";

import { pathToFileURL } from "url";

import { FindingSource, type Prisma } from "../src/generated/prisma";
import { prepareLlmFindingRow, type PreparedLlmFinding } from "../src/lib/audit/finding-rows";
import { assignFindingFingerprints } from "../src/lib/audit/fingerprint";
import { cleanCompactTitle, findingIdentity, parseAuditResult, type ParsedFinding } from "../src/lib/audit/parser";
import { prisma } from "../src/lib/prisma";
import { isPrismaKnownError } from "../src/lib/prisma-errors";

const USAGE = [
  "Usage: npx tsx scripts/reparse-llm-findings.ts [--apply]",
  "  (no flag)  dry-run: report the findings a re-parse would recover, write nothing",
  "  --apply    insert the recoverable findings",
].join("\n");

/** A result can hold a long report, so only the IDs are read in pages. */
export const RESULT_PAGE_SIZE = 200;

// The defaults of Prisma are 2 s to get a connection and 5 s for the transaction.
// A large report on a loaded machine can take longer.
const RESULT_TX_LIMITS = { maxWait: 30_000, timeout: 30_000 };

const STORED_FINDING_SELECT = {
  findingRef: true,
  title: true,
  filePath: true,
  fingerprint: true,
  sourceMetadata: true,
} satisfies Prisma.FindingSelect;

type StoredFinding = Prisma.FindingGetPayload<{ select: typeof STORED_FINDING_SELECT }>;

export interface ReparsedResult {
  id: string;
  /** LLM rows of the result before the run, the deleted ones too. */
  stored: number;
  parsed: number;
  recoverable: number;
}

export interface ReparseSummary {
  scanned: number;
  recoverable: number;
  /** Always 0 in a dry run. */
  inserted: number;
  /** Only the results with recoverable findings. */
  results: ReparsedResult[];
}

function metadataField(metadata: Prisma.JsonValue, field: string): unknown {
  return metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata[field] : undefined;
}

/** The refinement can clear a file that is no real path and keep it as a claim. */
function storedFile({ filePath, sourceMetadata }: StoredFinding): string | null {
  const claim = metadataField(sourceMetadata, "rawPathClaim");
  return filePath ?? (typeof claim === "string" ? claim : null);
}

/** A parsed finding, prepared as in the import. */
interface Candidate {
  row: PreparedLlmFinding;
  /** What its fingerprint hashes: the path of the report, and the title as stored. */
  hashed: { filePath: string | null; title: string; findingRef: string | null };
  /** The fingerprints that the import can give it: the base one, then the one with its ID. */
  fingerprints: string[];
}

function toCandidate(auditResultId: string, finding: ParsedFinding): Candidate {
  const row = prepareLlmFindingRow(finding);
  const hashed = { filePath: finding.filePath, title: row.title, findingRef: row.findingRef };
  // The second entry finds the first fingerprint taken and gets the one with the ID.
  return { row, hashed, fingerprints: assignFindingFingerprints(auditResultId, FindingSource.LLM, [hashed, hashed]) };
}

/** One way to recognize a stored row. Equal keys mean the same finding, and `null` matches nothing. */
interface Match {
  stored: (finding: StoredFinding) => string | null;
  candidate: (candidate: Candidate) => string | null;
}

/** The refinement can change the file of a row, but not its fingerprint. */
const FINGERPRINT_MATCHES: Match[] = [0, 1].map((index) => ({
  stored: ({ findingRef, fingerprint }) => JSON.stringify([findingRef, fingerprint]),
  candidate: ({ row, fingerprints }) => JSON.stringify([row.findingRef, fingerprints[index]]),
}));

/** Matches on the ID, the title and the file. `titleOf` gives the title of a stored row. */
function identityMatches(titleOf: (stored: StoredFinding) => string): Match[] {
  const isRedacted = ({ sourceMetadata }: StoredFinding) => metadataField(sourceMetadata, "pathRedacted") === true;
  const storedIdentity = (stored: StoredFinding, filePath: string | null) =>
    findingIdentity({ findingRef: stored.findingRef, title: titleOf(stored), filePath });
  const withoutFile = (stored: StoredFinding) => (isRedacted(stored) ? storedIdentity(stored, null) : null);

  return [
    {
      stored: (stored) => (isRedacted(stored) ? null : storedIdentity(stored, storedFile(stored))),
      candidate: ({ hashed }) => findingIdentity(hashed),
    },
    {
      stored: (stored) => {
        const digest = metadataField(stored.sourceMetadata, "pathDigest");
        return isRedacted(stored) && typeof digest === "string" ? storedIdentity(stored, digest) : null;
      },
      candidate: ({ row }) => {
        const digest = row.sourceMetadata?.pathDigest;
        return digest === undefined ? null : findingIdentity({ ...row, filePath: digest });
      },
    },
    // The stored report has the masked path, so for a row whose path held a secret
    // the ID and the title must be enough. A finding with a readable file is another
    // one. A finding with no file comes last.
    {
      stored: withoutFile,
      candidate: ({ row }) => (row.sourceMetadata ? findingIdentity({ ...row, filePath: null }) : null),
    },
    {
      stored: withoutFile,
      candidate: ({ row, hashed }) => (hashed.filePath === null ? findingIdentity(row) : null),
    },
  ];
}

/** From the strongest match to the weakest. */
const MATCHES: Match[] = [
  ...FINGERPRINT_MATCHES,
  ...identityMatches(({ title }) => title),
  // Older imports left the bold marker or the separator of a compact line in the title.
  ...identityMatches(({ title }) => cleanCompactTitle(title)),
];

/** The candidates with no stored row. A stored row counts for one candidate only. */
function withoutStored(candidates: Candidate[], stored: StoredFinding[]): Candidate[] {
  let missing = candidates;
  let free = stored;
  for (const match of MATCHES) {
    if (missing.length === 0 || free.length === 0) break;
    const byKey = new Map<string, StoredFinding[]>();
    for (const finding of free) {
      const key = match.stored(finding);
      if (key === null) continue;
      const sameKey = byKey.get(key);
      if (sameKey) sameKey.push(finding);
      else byKey.set(key, [finding]);
    }
    const used = new Set<StoredFinding>();
    missing = missing.filter((candidate) => {
      const key = match.candidate(candidate);
      const finding = key === null ? undefined : byKey.get(key)?.pop();
      if (finding) used.add(finding);
      return !finding;
    });
    free = free.filter((finding) => !used.has(finding));
  }
  return missing;
}

/** The rows of the parsed findings that have no stored row yet. */
function missingRows(
  auditResultId: string,
  parsed: ParsedFinding[],
  stored: StoredFinding[],
): Prisma.FindingCreateManyInput[] {
  const missing = withoutStored(parsed.map((finding) => toCandidate(auditResultId, finding)), stored);
  const fingerprints = assignFindingFingerprints(
    auditResultId,
    FindingSource.LLM,
    missing.map(({ hashed }) => hashed),
    new Set(stored.map(({ fingerprint }) => fingerprint)),
  );
  return missing.map(({ row }, index) => ({
    ...row,
    auditResultId,
    source: FindingSource.LLM,
    fingerprint: fingerprints[index],
  }));
}

async function insertRows(
  tx: Prisma.TransactionClient,
  auditResultId: string,
  data: Prisma.FindingCreateManyInput[],
): Promise<void> {
  try {
    // No `skipDuplicates`: a collision must be seen, not skipped.
    await tx.finding.createMany({ data });
  } catch (error) {
    // The message of a Prisma error can quote the rows. The output has only IDs.
    const reason = isPrismaKnownError(error) ? error.code : error instanceof Error ? error.name : "unknown error";
    throw new Error(`Could not insert the findings of result ${auditResultId}: ${reason}`, { cause: error });
  }
}

/** What the live result has and misses, or `null` when it was deleted since its ID was read. */
async function reparseResult(id: string, apply: boolean): Promise<ReparsedResult | null> {
  return prisma.$transaction(async (tx) => {
    // An audit can replace the result at any time. It takes the same lock, so it
    // retires the new rows too, or this query waits for it and finds nothing.
    if (apply) await tx.$queryRaw`SELECT id FROM audit_results WHERE id = ${id} FOR UPDATE`;
    const result = await tx.auditResult.findUnique({
      where: { id, deletedAt: null },
      select: {
        markdownRaw: true,
        // The deleted rows too: a finding that was removed must not come back.
        findings: { where: { source: FindingSource.LLM }, select: STORED_FINDING_SELECT },
      },
    });
    if (!result) return null;

    const parsed = parseAuditResult(result.markdownRaw).findings;
    const rows = missingRows(id, parsed, result.findings);
    if (apply && rows.length > 0) await insertRows(tx, id, rows);
    return { id, stored: result.findings.length, parsed: parsed.length, recoverable: rows.length };
  }, RESULT_TX_LIMITS);
}

/** The IDs of the live results, one page at a time. */
async function* liveResultIds(): AsyncGenerator<string> {
  for (let after = ""; ; ) {
    const page = await prisma.auditResult.findMany({
      where: { deletedAt: null, id: { gt: after } },
      select: { id: true },
      orderBy: { id: "asc" },
      take: RESULT_PAGE_SIZE,
    });
    yield* page.map(({ id }) => id);
    if (page.length < RESULT_PAGE_SIZE) return;
    after = page[page.length - 1].id;
  }
}

export async function reparseLlmFindings({ apply }: { apply: boolean }): Promise<ReparseSummary> {
  const summary: ReparseSummary = { scanned: 0, recoverable: 0, inserted: 0, results: [] };
  for await (const id of liveResultIds()) {
    const result = await reparseResult(id, apply);
    if (!result) continue;
    summary.scanned += 1;
    if (result.recoverable === 0) continue;

    summary.results.push(result);
    summary.recoverable += result.recoverable;
    if (apply) summary.inserted += result.recoverable;
  }
  return summary;
}

function printSummary(summary: ReparseSummary, apply: boolean): void {
  console.log(`Mode: ${apply ? "APPLY (rows inserted)" : "DRY-RUN (no writes)"}`);
  console.log(`Results scanned:                   ${summary.scanned}`);
  console.log(`Results with recoverable findings: ${summary.results.length}`);
  console.log(`Findings recoverable:              ${summary.recoverable}`);
  console.log(`Findings inserted:                 ${summary.inserted}`);
  if (summary.results.length === 0) return;

  console.log("");
  console.log("Top 20 affected results:");
  const top = [...summary.results].sort((a, b) => b.recoverable - a.recoverable).slice(0, 20);
  for (const { id, stored, parsed, recoverable } of top) {
    console.log(`  ${id}  stored=${stored}  parsed=${parsed}  +${recoverable}`);
  }
}

export async function main(argv: string[]): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const apply = argv.includes("--apply");
  try {
    printSummary(await reparseLlmFindings({ apply }), apply);
  } finally {
    // An open connection keeps the process running after its work is done.
    await prisma.$disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

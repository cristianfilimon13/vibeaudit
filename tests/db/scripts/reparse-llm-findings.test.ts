/**
 * The recovery script on a real Postgres: a stored report, the rows that the
 * first import kept, and the rows after `--apply`.
 *
 * The script scans every live result of the database and writes to it, so this
 * file has a database of its own, with only the rows of the current case.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";

import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { Prisma } from "@/generated/prisma";
import { redactedPathMetadata, surrogateFingerprint } from "@/lib/audit/fingerprint";
import { redactSecrets } from "@/lib/audit/secret-redaction";
import { dbClient } from "../setup";
import { seedAuditRun, syntheticReport, type SeededAuditRun, type SyntheticFinding } from "../helpers/audit-run";

const databases = vi.hoisted(() => {
  const sharedUrl = process.env.TEST_DATABASE_URL;
  if (!sharedUrl) throw new Error("TEST_DATABASE_URL is required for tests/db");
  const own = new URL(sharedUrl);
  own.pathname += `_reparse_${process.pid}`;
  // `../setup` already ran as the setup file. Its next import opens this database.
  process.env.TEST_DATABASE_URL = own.href;
  vi.resetModules();
  return { sharedUrl, ownUrl: own.href, ownName: own.pathname.slice(1) };
});

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../setup")).dbClient }));
vi.mock("@/lib/logger", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// The script loads the dotenv file of the checkout, which names the dev database.
vi.mock("dotenv/config", () => ({}));

import { main, reparseLlmFindings, RESULT_PAGE_SIZE } from "../../../scripts/reparse-llm-findings";

const ROOT = path.resolve(__dirname, "../../..");
// Nothing listens on port 1: every connection is refused.
const UNREACHABLE_DATABASE_URL = "postgresql://nobody@127.0.0.1:1/none";

const DB_CASE = { timeout: 20_000 };
// `migrate deploy` applies every migration to an empty database.
const DATABASE_SETUP_MS = 110_000;

const FILE = "src/api/orders.ts";
const KEPT: SyntheticFinding = { ref: "H-01", title: "Missing owner check", file: FILE };
const LOST: SyntheticFinding = { ref: "M-01", title: "Verbose error answer", file: "src/errors.ts", line: 7 };

// Fake, and joined here so that no scanner reads it as a key.
const SECRET = ["sk", "synthetic", "not", "a", "real", "key"].join("-");
const OTHER_SECRET = ["sk", "synthetic", "another", "fake", "key"].join("-");

const runs: SeededAuditRun[] = [];

async function onSharedDatabase(sql: string): Promise<void> {
  const client = new Client({ connectionString: databases.sharedUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  // The name comes from the test database, so no other one can be dropped below.
  expect(databases.ownName).toMatch(/^vibeaudit_test\w*_reparse_\d+$/);
  await onSharedDatabase(`DROP DATABASE IF EXISTS "${databases.ownName}"`);
  await onSharedDatabase(`CREATE DATABASE "${databases.ownName}"`);
  await promisify(execFile)("npx", ["prisma", "migrate", "deploy"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databases.ownUrl },
  });
  // If the mock above missed the import of the script, its own client would fail
  // here. It could not reach the dev database.
  vi.stubEnv("DATABASE_URL", UNREACHABLE_DATABASE_URL);
  const [{ name }] = await dbClient.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  expect(name).toBe(databases.ownName);
}, DATABASE_SETUP_MS);

afterAll(async () => {
  await dbClient.$disconnect();
  await onSharedDatabase(`DROP DATABASE IF EXISTS "${databases.ownName}" WITH (FORCE)`);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const run of runs.splice(0)) await run.cleanup();
});

/** A report in the legacy format, whose findings have no ID. */
function legacyReport(findings: Pick<SyntheticFinding, "title" | "file">[]): string {
  const sections = findings.map(
    ({ title, file }) => `### [HIGH] — ${title}\n\n**File:** \`${file}\`\n**Description:** A synthetic problem.`,
  );
  return ["## Grade: C", ...sections].join("\n\n");
}

/** A result with this stored text and no findings. Returns its id. */
async function seedResult(markdownRaw: string, deletedAt: Date | null = null): Promise<string> {
  const run = await seedAuditRun(["SECURITY"], { status: "COMPLETED" });
  runs.push(run);
  const { id } = await dbClient.auditResult.create({
    data: { auditRunId: run.runId, auditPromptId: run.promptIds[0], markdownRaw, promptVersion: 1, deletedAt },
    select: { id: true },
  });
  return id;
}

/** A row as the first import wrote it, with `changes` made to it later. */
async function storeFinding(
  auditResultId: string,
  { ref, title, file }: SyntheticFinding,
  changes: Partial<Prisma.FindingUncheckedCreateInput> = {},
): Promise<void> {
  await dbClient.finding.create({
    data: {
      auditResultId,
      severity: "HIGH",
      category: "SECURITY",
      title,
      description: "Stored by the first import.",
      filePath: file,
      findingRef: ref,
      fingerprint: surrogateFingerprint(auditResultId, "LLM", file, title),
      ...changes,
    },
  });
}

/** Every row of the result, the deleted ones too. */
function rowsOf(auditResultId: string) {
  return dbClient.finding.findMany({
    where: { auditResultId },
    orderBy: [{ findingRef: "asc" }, { title: "asc" }, { id: "asc" }],
  });
}

function fingerprintWithId(auditResultId: string, { ref, title, file }: SyntheticFinding): string {
  return createHash("sha256").update(`${auditResultId}LLM${file}${title}${ref}`).digest("hex");
}

/** Waits until `work` ends or waits for a lock that the transaction of `tx` holds. */
async function endedOrBlocked(tx: Prisma.TransactionClient, work: Promise<unknown>): Promise<void> {
  let ended = false;
  const end = () => {
    ended = true;
  };
  work.then(end, end);
  const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  await expect
    .poll(async () => {
      // Not through `tx`: a transaction reads one snapshot of the activity view.
      const [{ blocked }] = await dbClient.$queryRaw<{ blocked: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
        ) AS blocked`;
      return ended || blocked;
    }, { timeout: 10_000 })
    .toBe(true);
}

/** What the script reported for this result, or undefined when nothing is missing. */
async function reparse(auditResultId: string, apply = true) {
  const { results } = await reparseLlmFindings({ apply });
  return results.find(({ id }) => id === auditResultId);
}

describe("reparseLlmFindings (real DB)", DB_CASE, () => {
  it("inserts a missing finding with its fingerprint, and nothing on the second run", async () => {
    const id = await seedResult(syntheticReport({ findings: [KEPT, LOST] }));
    await storeFinding(id, KEPT);
    const [stored] = await rowsOf(id);
    const result = await dbClient.auditResult.findUniqueOrThrow({ where: { id } });

    expect(await reparse(id)).toEqual({ id, stored: 1, parsed: 2, recoverable: 1 });

    const rows = await rowsOf(id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(stored);
    expect(rows[1]).toMatchObject({
      findingRef: "M-01",
      severity: "MEDIUM",
      status: "OPEN",
      source: "LLM",
      category: "SECURITY",
      title: LOST.title,
      filePath: LOST.file,
      lineNumber: 7,
      fingerprint: surrogateFingerprint(id, "LLM", LOST.file, LOST.title),
    });
    // The result is not scored or certified again.
    expect(await dbClient.auditResult.findUniqueOrThrow({ where: { id } })).toEqual(result);

    expect(await reparse(id)).toBeUndefined();
    expect(await rowsOf(id)).toEqual(rows);
  });

  it("inserts the other finding with the same title and file, with its ID in the fingerprint", async () => {
    // The import before ADR-49 kept the most severe of the two, here the second.
    const lost = { ...KEPT, ref: "M-01", line: 48 };
    const id = await seedResult(syntheticReport({ findings: [lost, KEPT] }));
    await storeFinding(id, KEPT);
    const [stored] = await rowsOf(id);

    expect(await reparse(id)).toMatchObject({ recoverable: 1 });

    const rows = await rowsOf(id);
    expect(rows).toEqual([
      stored,
      expect.objectContaining({ findingRef: "M-01", lineNumber: 48, fingerprint: fingerprintWithId(id, lost) }),
    ]);
    expect(await reparse(id)).toBeUndefined();
    expect(await rowsOf(id)).toEqual(rows);
  });

  it("inserts a finding that reuses a stored ID with another title", async () => {
    const lost = { ...KEPT, title: "Missing rate limit" };
    const id = await seedResult(syntheticReport({ findings: [KEPT, lost] }));
    await storeFinding(id, KEPT);

    expect(await reparse(id)).toMatchObject({ recoverable: 1 });

    expect((await rowsOf(id)).map(({ findingRef, title }) => [findingRef, title])).toEqual([
      ["H-01", KEPT.title],
      ["H-01", lost.title],
    ]);
  });

  it("recovers a finding with no ID from a report in the legacy format", async () => {
    const id = await seedResult(legacyReport([KEPT, LOST]));
    await storeFinding(id, KEPT, { findingRef: null });

    expect(await reparse(id)).toEqual({ id, stored: 1, parsed: 2, recoverable: 1 });

    expect((await rowsOf(id)).map(({ findingRef, title }) => [findingRef, title])).toEqual([
      [null, KEPT.title],
      [null, LOST.title],
    ]);
    expect(await reparse(id)).toBeUndefined();
  });

  it("tells a stored title that starts with a separator from the same title without it", async () => {
    const stored = { ...KEPT, title: `— ${KEPT.title}` };
    const id = await seedResult(syntheticReport({ findings: [KEPT, stored] }));
    await storeFinding(id, stored);

    expect(await reparse(id)).toMatchObject({ parsed: 2, recoverable: 1 });

    expect((await rowsOf(id)).map(({ title }) => title).sort()).toEqual([KEPT.title, stored.title].sort());
    expect(await reparse(id)).toBeUndefined();
  });

  describe("a stored finding whose file held a secret", () => {
    const secretFile = (dir: string, secret: string): SyntheticFinding => ({ ...KEPT, file: `${dir}/${secret}.json` });
    const storeSecretFile = (id: string, finding: SyntheticFinding) =>
      storeFinding(id, finding, { filePath: null, sourceMetadata: redactedPathMetadata(finding.file)! });

    it("does not hide a finding with the same ID and title in another file", async () => {
      const secret = secretFile("config", SECRET);
      const id = await seedResult(redactSecrets(syntheticReport({ findings: [KEPT, secret] })).value!);
      await storeSecretFile(id, secret);

      expect(await reparse(id)).toMatchObject({ parsed: 2, recoverable: 1 });

      expect((await rowsOf(id)).map(({ filePath }) => filePath).sort()).toEqual([null, KEPT.file]);
      expect(await reparse(id)).toBeUndefined();
    });

    it("counts for one finding only", async () => {
      const [first, second] = [secretFile("config", SECRET), secretFile("deploy", OTHER_SECRET)];
      const id = await seedResult(redactSecrets(syntheticReport({ findings: [first, second] })).value!);
      await storeSecretFile(id, first);

      expect(await reparse(id)).toMatchObject({ parsed: 2, recoverable: 1 });

      expect(await rowsOf(id)).toHaveLength(2);
      expect(await reparse(id)).toBeUndefined();
    });
  });

  it("does not store a masked path as the file of a recovered finding", async () => {
    // The runner stores the report with its secrets masked, so the real path is lost.
    const report = syntheticReport({ findings: [{ ...KEPT, file: `config/${SECRET}.json` }] });
    const id = await seedResult(redactSecrets(report).value!);

    expect(await reparse(id)).toMatchObject({ recoverable: 1 });

    expect(await rowsOf(id)).toEqual([
      expect.objectContaining({ filePath: null, sourceMetadata: { pathRedacted: true }, redactionApplied: true }),
    ]);
    expect(await reparse(id)).toBeUndefined();
  });

  describe("a finding that is already stored", () => {
    // The refinement clears a file with a space in it.
    const SPACED: SyntheticFinding = { ...KEPT, file: "docs/run book.md" };
    const SECRET_PATH: SyntheticFinding = { ...KEPT, file: `config/${SECRET}.json` };

    it.each<{ name: string; finding: SyntheticFinding; changes: (id: string) => Partial<Prisma.FindingUncheckedCreateInput> }>([
      {
        // A copy has its own fingerprint, so only the identity can match.
        name: "file kept as a claim, on a copy",
        finding: SPACED,
        changes: () => ({
          filePath: null,
          sourceMetadata: { rawPathClaim: SPACED.file },
          fingerprint: "copy:synthetic",
          lineageStatus: "CARRIED_OVER",
        }),
      },
      {
        name: "file cleared, base fingerprint",
        finding: SPACED,
        changes: () => ({ filePath: null }),
      },
      {
        name: "file cleared, ID in the fingerprint",
        finding: SPACED,
        changes: (id) => ({ filePath: null, fingerprint: fingerprintWithId(id, SPACED) }),
      },
      {
        name: "file that held a secret",
        finding: SECRET_PATH,
        changes: () => ({ filePath: null, sourceMetadata: redactedPathMetadata(SECRET_PATH.file)! }),
      },
      { name: "deleted", finding: KEPT, changes: () => ({ deletedAt: new Date() }) },
      { name: "marked as a false positive", finding: KEPT, changes: () => ({ status: "FALSE_POSITIVE" }) },
    ])("stays as it is, and only the missing one is added: $name", async ({ finding, changes }) => {
      // The runner stores the report with its secrets masked.
      const id = await seedResult(redactSecrets(syntheticReport({ findings: [finding, LOST] })).value!);
      await storeFinding(id, finding, changes(id));
      const before = await rowsOf(id);

      expect(await reparse(id)).toMatchObject({ parsed: 2, recoverable: 1 });

      expect(await rowsOf(id)).toEqual([...before, expect.objectContaining({ findingRef: LOST.ref })]);
    });
  });

  // The parser once left the bold marker or the separator of these forms in the title.
  it.each([
    { line: `**H-01: Missing owner check** in \`${FILE}\``, title: `Missing owner check** in \`${FILE}\`` },
    { line: `**H-01** — Missing owner check in \`${FILE}\``, title: `— Missing owner check in \`${FILE}\`` },
    { line: `**H-01 — Missing owner check:** see \`${FILE}\``, title: `— Missing owner check:** see \`${FILE}\`` },
  ])("finds the row of a compact finding under its old title: $title", async ({ line, title }) => {
    const report = ["## Summary", "A synthetic report.", line, `**M-01:** Verbose error answer in \`${LOST.file}\``];
    const id = await seedResult(`${report.join("\n\n")}\n`);
    await storeFinding(id, { ...KEPT, title }, { status: "FALSE_POSITIVE" });
    const before = await rowsOf(id);

    expect(await reparse(id)).toMatchObject({ parsed: 2, recoverable: 1 });

    expect(await rowsOf(id)).toEqual([...before, expect.objectContaining({ findingRef: "M-01" })]);
  });

  it("ignores a deleted result", async () => {
    const id = await seedResult(syntheticReport({ findings: [KEPT] }), new Date());

    expect(await reparse(id)).toBeUndefined();
    expect(await rowsOf(id)).toEqual([]);
  });

  it("masks a secret in the recovered text before the row is written", async () => {
    const id = await seedResult(
      syntheticReport({
        findings: [
          {
            ref: "C-01",
            title: `Key ${SECRET} in the source`,
            file: FILE,
            body: `The key ${SECRET} is committed.\n\`\`\`ts\nconst key = "${SECRET}";\n\`\`\``,
          },
          { ref: "H-01", title: "Key in a file name", file: `config/${SECRET}.json` },
        ],
      }),
    );

    expect(await reparse(id)).toMatchObject({ recoverable: 2 });

    const rows = await rowsOf(id);
    expect(rows).toEqual([
      expect.objectContaining({
        title: "Key sk-***REDACTED*** in the source",
        description: "The key sk-***REDACTED*** is committed.",
        codeSnippet: 'const key = "sk-***REDACTED***";',
        redactionApplied: true,
      }),
      expect.objectContaining({
        filePath: null,
        sourceMetadata: redactedPathMetadata(`config/${SECRET}.json`),
        redactionApplied: true,
      }),
    ]);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(await reparse(id)).toBeUndefined();
  });

  it("masks a secret in the category of a legacy finding", async () => {
    const id = await seedResult(`${legacyReport([KEPT])}\n**Category:** Key ${SECRET}\n`);

    expect(await reparse(id)).toMatchObject({ recoverable: 1 });

    expect(await rowsOf(id)).toEqual([
      expect.objectContaining({ category: "Key sk-***REDACTED***", redactionApplied: true }),
    ]);
  });

  it("reads the results that do not fit in one page", async () => {
    const markdownRaw = syntheticReport({ findings: [LOST] });
    const first = await seedResult(markdownRaw);
    const { auditRunId, auditPromptId } = await dbClient.auditResult.findUniqueOrThrow({ where: { id: first } });
    const { projectId } = await dbClient.auditRun.findUniqueOrThrow({ where: { id: auditRunId } });
    const auditRuns = await dbClient.auditRun.createManyAndReturn({
      data: Array.from({ length: RESULT_PAGE_SIZE }, (_, index) => ({
        projectId,
        slug: `page-${index}`,
        status: "COMPLETED" as const,
      })),
      select: { id: true },
    });
    await dbClient.auditResult.createMany({
      data: auditRuns.map(({ id }) => ({ auditRunId: id, auditPromptId, markdownRaw, promptVersion: 1 })),
    });
    const all = RESULT_PAGE_SIZE + 1;

    expect(await reparseLlmFindings({ apply: false })).toMatchObject({ scanned: all, recoverable: all, inserted: 0 });
    expect(await reparseLlmFindings({ apply: true })).toMatchObject({ scanned: all, recoverable: all, inserted: all });
    expect(await dbClient.finding.count()).toBe(all);
    expect(await reparseLlmFindings({ apply: true })).toMatchObject({ scanned: all, recoverable: 0, inserted: 0 });
  }, 60_000);

  it("adds nothing to a result that a new audit replaces at the same time", async () => {
    const id = await seedResult(syntheticReport({ findings: [LOST] }));

    const work = await dbClient.$transaction(async (tx) => {
      await tx.auditResult.update({ where: { id }, data: { deletedAt: new Date() } });
      const pending = reparseLlmFindings({ apply: true });
      await endedOrBlocked(tx, pending);
      return { pending };
    }, { timeout: 15_000 });

    expect(await work.pending).toEqual({ scanned: 0, recoverable: 0, inserted: 0, results: [] });
    expect(await rowsOf(id)).toEqual([]);
  });

  it("compares a report with thousands of stored findings in linear time", async () => {
    const findings = Array.from({ length: 4_000 }, (_, index) => ({ ...KEPT, title: `Synthetic problem ${index}` }));
    const id = await seedResult(syntheticReport({ findings }));
    await reparseLlmFindings({ apply: true });
    expect(await dbClient.finding.count({ where: { auditResultId: id } })).toBe(findings.length);

    // CPU time: the load of the machine does not count.
    const before = process.cpuUsage();
    expect(await reparseLlmFindings({ apply: false })).toMatchObject({ scanned: 1, recoverable: 0 });
    const { user, system } = process.cpuUsage(before);

    expect((user + system) / 1_000).toBeLessThan(2_000);
  }, 60_000);

  it("writes nothing in a dry run", async () => {
    const id = await seedResult(syntheticReport({ findings: [KEPT, LOST] }));
    await storeFinding(id, KEPT);
    const before = await rowsOf(id);

    const { inserted, results } = await reparseLlmFindings({ apply: false });

    expect(inserted).toBe(0);
    expect(results).toContainEqual({ id, stored: 1, parsed: 2, recoverable: 1 });
    expect(await rowsOf(id)).toEqual(before);
  });

  it.each([
    { name: "none of the two is stored", stored: 0 },
    { name: "one of the two is stored", stored: 1 },
  ])("fails on an unexpected collision and names only the result: $name", async ({ stored }) => {
    // Two titles that become equal once their secrets are masked, with no ID to tell
    // them apart.
    const id = await seedResult(
      legacyReport([
        { title: `Leaked key ${SECRET}`, file: FILE },
        { title: `Leaked key ${OTHER_SECRET}`, file: FILE },
      ]),
    );
    if (stored) await storeFinding(id, { ...KEPT, title: "Leaked key sk-***REDACTED***" }, { findingRef: null });
    const before = await rowsOf(id);

    await expect(reparseLlmFindings({ apply: true })).rejects.toThrow(
      new Error(`Could not insert the findings of result ${id}: P2002`),
    );
    expect(await rowsOf(id)).toEqual(before);
  });
});

describe("the command line of scripts/reparse-llm-findings", DB_CASE, () => {
  it("prints the usage for --help and writes nothing, even with --apply", async () => {
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const id = await seedResult(syntheticReport({ findings: [LOST] }));

    await main(["--help", "--apply"]);

    expect(output.mock.calls.flat().join("\n")).toContain("Usage: npx tsx scripts/reparse-llm-findings.ts [--apply]");
    expect(await rowsOf(id)).toEqual([]);
  });

  it("inserts only with --apply, and prints no text of a finding", async () => {
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const id = await seedResult(syntheticReport({ findings: [LOST] }));

    await main([]);
    expect(await rowsOf(id)).toEqual([]);
    await main(["--apply"]);
    expect(await rowsOf(id)).toHaveLength(1);

    const printed = output.mock.calls.flat().join("\n");
    expect(printed).toContain("DRY-RUN");
    expect(printed).toContain("APPLY");
    expect(printed).not.toContain(LOST.title);
  });
});

// A process still running here is killed, so a hang fails the case instead of the
// whole run. npx starts tsx, which starts node: the kill goes to the whole group.
const KILL_AFTER_MS = 60_000;

/** `npx tsx scripts/reparse-llm-findings.ts`, always as a dry run. */
function runScript(databaseUrl: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("npx", ["tsx", "scripts/reparse-llm-findings.ts"], {
      cwd: ROOT,
      // A clean env. The missing dotenv file keeps the dev database out of the case.
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DATABASE_URL: databaseUrl,
        LOG_LEVEL: "info",
        DOTENV_CONFIG_PATH: path.join(ROOT, ".env.nonexistent"),
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
    }
    const killer = setTimeout(() => {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    }, KILL_AFTER_MS);
    child.on("error", (error) => {
      clearTimeout(killer);
      reject(error);
    });
    // After "exit", once the output streams are drained.
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, output });
    });
  });
}

describe("scripts/reparse-llm-findings as a real process", () => {
  it("reports the recoverable findings, writes nothing and exits 0 on its own", async () => {
    const id = await seedResult(syntheticReport({ findings: [LOST] }));

    const { code, output } = await runScript(databases.ownUrl);

    expect(code, output).toBe(0);
    expect(output).toContain("DRY-RUN");
    // The seeded result is only in the database of this file.
    expect(output).toContain(`${id}  stored=0  parsed=1  +1`);
    expect(output).not.toContain(LOST.title);
    expect(await rowsOf(id)).toEqual([]);
  }, 90_000);

  it("exits 1 on its own when the database does not answer", async () => {
    const { code, output } = await runScript(UNREACHABLE_DATABASE_URL);

    expect(code, output).toBe(1);
    expect(output).not.toContain("DRY-RUN");
  }, 90_000);
});

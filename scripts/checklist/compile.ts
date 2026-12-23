#!/usr/bin/env npx tsx
/**
 * Compile a checklist from a repo and the catalog in the DB.
 *
 * Usage:
 *   npx tsx scripts/checklist/compile.ts --repo <dir> --dry-run [--out <file>]
 *   npx tsx scripts/checklist/compile.ts --repo <dir> --project <id> [--approve] [--out <file>]
 *
 * Flags:
 *   --repo <dir>        the repository to compile against (required)
 *   --domains <list>    comma-separated AuditDomain values (default SECURITY)
 *   --engine <engine>   claude_cli | codex_cli | claude_api | claude_sdk | openrouter (default claude_cli)
 *   --model <model>     engine model (CLI / OpenRouter)
 *   --project <id>      write a DRAFT ChecklistVersion on this project
 *   --dry-run           write nothing to the DB (exactly one of --project / --dry-run)
 *   --approve           approve the DRAFT unedited (only with --project), as the project owner
 *   --out <file>        write `{ summary, items }` as JSON
 *
 * Reads the catalog from the DB in both modes. API engines spend real money
 * (bounded by CHECKLIST_COMPILE_BUDGET_USD); CLI engines run on the user's
 * subscription. Mutants run on a trial copy under CLONE_BASE_DIR, never in --repo.
 */
import "dotenv/config";

import { existsSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { AuditDomain } from "@/generated/prisma";
import { normalizeAuditEngine } from "@/lib/audit/backend";
import { approveDraftUnedited } from "@/lib/checklist/approve-unedited";
import { compileChecklist } from "@/lib/checklist/compile/compile";
import { prisma } from "@/lib/prisma";

type Args = {
  repo: string;
  domains: AuditDomain[];
  engine: NonNullable<ReturnType<typeof normalizeAuditEngine>>;
  model?: string;
  project?: string;
  dryRun: boolean;
  approve: boolean;
  out?: string;
};

const VALUE_FLAGS = new Set(["--repo", "--domains", "--engine", "--model", "--project", "--out"]);
const BOOLEAN_FLAGS = new Set(["--dry-run", "--approve"]);

function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (BOOLEAN_FLAGS.has(flag)) {
      booleans.add(flag);
    } else if (VALUE_FLAGS.has(flag)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      values.set(flag, value);
      i += 1;
    } else {
      throw new Error(`unknown argument "${flag}"`);
    }
  }

  const repo = values.get("--repo");
  if (!repo) throw new Error("--repo <dir> is required");
  const repoPath = path.resolve(repo);
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) throw new Error(`--repo ${repo} is not a directory`);

  const domains = (values.get("--domains") ?? "SECURITY").split(",").map((d) => d.trim()).filter(Boolean);
  const known = new Set<string>(Object.values(AuditDomain));
  const unknown = domains.filter((d) => !known.has(d));
  if (domains.length === 0 || unknown.length > 0) throw new Error(`--domains: unknown domain(s) ${unknown.join(", ") || "(empty)"}`);

  const engine = normalizeAuditEngine(values.get("--engine") ?? "claude_cli");
  if (!engine) throw new Error(`--engine: unknown engine "${values.get("--engine")}"`);

  const project = values.get("--project");
  const dryRun = booleans.has("--dry-run");
  if (Boolean(project) === dryRun) throw new Error("pass exactly one of --project <id> or --dry-run");
  const approve = booleans.has("--approve");
  if (approve && !project) throw new Error("--approve needs --project");

  return {
    repo: repoPath,
    domains: domains as AuditDomain[],
    engine,
    model: values.get("--model"),
    project,
    dryRun,
    approve,
    out: values.get("--out"),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  let ownerId: string | null = null;
  if (args.project) {
    const project = await prisma.project.findFirst({
      where: { id: args.project, deletedAt: null },
      select: { id: true, userId: true },
    });
    if (!project) throw new Error(`project ${args.project} not found`);
    ownerId = project.userId;
  }

  const started = Date.now();
  console.log(
    `compiling ${args.domains.join(",")} on ${args.repo} with ${args.engine}${args.model ? ` (${args.model})` : ""}${args.dryRun ? " — dry run, no DB writes" : ` — project ${args.project}`}`
  );
  const result = await compileChecklist({
    projectId: args.project ?? null,
    repoPath: args.repo,
    domains: args.domains,
    engine: args.engine,
    model: args.model,
    trigger: "initial",
    onProgress: (done, total) => console.log(`  ${done}/${total} checks`),
  });

  if (args.out) {
    const outPath = path.resolve(args.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify({ summary: result.summary, items: result.items }, null, 2)}\n`, "utf8");
    console.log(`wrote ${outPath}`);
  }

  if (args.approve && result.versionId && ownerId) {
    await approveDraftUnedited(result.versionId, ownerId);
    console.log(`approved version ${result.versionId}`);
  }

  const s = result.summary;
  console.log(
    [
      `\nversion      ${result.versionId ?? "(dry run)"}`,
      `items        ${s.items} (compiled ${s.compiled}, partial ${s.partial}, judged ${s.judged}, failed ${s.failed})`,
      `attempts     ${s.attemptsTotal}`,
      `flags        ${Object.entries(s.flagsByKind).map(([flag, n]) => `${flag}=${n}`).join(" ") || "(none)"}`,
      `budget hit   ${s.budgetHit}`,
      `cost         $${s.costUsd.toFixed(4)}`,
      `profile      ${s.selectorVersion} ${s.profileHash.slice(0, 12)} (${s.filesProfiled} files)`,
      `duration     ${((Date.now() - started) / 1000).toFixed(1)}s`,
    ].join("\n")
  );
}

main()
  .catch((error: unknown) => {
    console.error(`checklist compile failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

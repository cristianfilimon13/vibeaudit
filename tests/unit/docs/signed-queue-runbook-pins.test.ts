// @vitest-environment node
/**
 * Regression pins for the runbook of the signed queue jobs (SELF-HOSTING →
 * Signed queue jobs) and for the consequences in its decision record. Each pin
 * holds a doc fix: a step an operator follows during the maintenance window, a
 * promise about what happens to a job after the update, or a number that comes
 * from the code. Where the doc names a value or a message of the code, the test
 * takes it from the code, so the two cannot drift apart.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";

const logWarn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: logWarn, error: vi.fn(), debug: vi.fn() },
}));
const runUpdateMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: { auditRun: { updateMany: (...a: unknown[]) => runUpdateMany(...a) } },
}));

import { validateEnv } from "@/lib/env";
import { handleDeadLetteredJob } from "@/lib/queue/dead-letter";
import { readSignedJobData } from "@/lib/queue/signing";
import {
  WATCHDOG_MAX_RETRIES,
  WATCHDOG_PREPARING_STALE_MS,
  WATCHDOG_STALE_MS,
} from "@/lib/watchdog-constants";

const REPO = resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(join(REPO, file), "utf8");
const SELF_HOSTING = read("SELF-HOSTING.md");
const ADR = read("docs/00_reference/decisions/ADR-21-job-signature-binds-queue-and-name.md");

const between = (text: string, start: string, end: string) => {
  const from = text.indexOf(start);
  if (from === -1) throw new Error(`The doc no longer has: ${start}`);
  const to = text.indexOf(end, from + start.length);
  return text.slice(from, to === -1 ? undefined : to);
};

const SECTION = between(SELF_HOSTING, "### Signed queue jobs", "\n### ");
const step = (n: number) => between(SECTION, `\n${n}. `, `\n${n + 1}. `);
const AUTH_SECRET_ITEM = between(SECTION, "- `AUTH_SECRET` has at least 32 characters", "\n- ");
const BACKUP = between(SELF_HOSTING, "## Back up and restore", "\n## ");
const CONSEQUENCES = between(ADR, "## Consequences", "\n## ");
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five"];

/** The value the app gets for `key` when the env does not set it. */
function appDefault(key: string): unknown {
  const saved = process.env;
  process.env = { ...saved };
  delete process.env[key];
  try {
    return validateEnv()[key as keyof ReturnType<typeof validateEnv>];
  } finally {
    process.env = saved;
  }
}

/** Runs `fn` with queue signing enforced through the app's own env. */
async function withEnforcement<T>(fn: () => Promise<T> | T): Promise<T> {
  const saved = process.env;
  process.env = { ...saved, QUEUE_SIGNING_ENFORCE: "true" };
  try {
    return await fn();
  } finally {
    process.env = saved;
  }
}

describe("the drain count of the maintenance window", () => {
  it("reads database 0 of the bundled redis, and says what to read on another one", () => {
    // The Required table's REDIS_URL names no database, so it is database 0, the
    // one a plain redis-cli reads. An own Redis or another database reads as empty.
    const row = between(SELF_HOSTING, "| `REDIS_URL` |", "\n");
    expect(row).toContain("@redis:6379`");
    expect(step(3)).toContain("The command reads database 0 of the bundled `redis` service");
    expect(step(3)).toContain(
      "If your `REDIS_URL` names your own Redis or another database, run the same `LLEN`, `HEXISTS` and `ZCARD` reads"
    );
  });

  it("counts every state a queued job can wait in, on the four work queues", () => {
    expect(step(3)).toContain("for q in audit-runs repo-clone graph-index prompt-generation;");
    for (const count of [
      "LLEN bull:$q:wait",
      "LLEN bull:$q:active",
      "HEXISTS bull:$q:meta paused",
      "LLEN bull:$q:paused",
      "ZCARD bull:$q:delayed",
      "ZCARD bull:$q:prioritized",
    ]) {
      expect(step(3)).toContain(count);
    }
  });

  it("sends a paused queue to a resume, not back to the wait of step 2", () => {
    // No worker takes the jobs of a paused queue, so waiting never empties it.
    expect(step(3)).toContain("no worker takes the jobs of a paused queue");
    expect(step(3)).toContain("resume the queue with the tool that paused it, then run the command again.");
    expect(step(3)).toContain("If another count is not 0, go back to step 2.");
    expect(step(3)).not.toContain("If a count is not 0, go back to step 2.");
  });
});

describe("what happens to a job after the update", () => {
  it("gives the watchdog's own stale windows before it puts a run back", () => {
    const minutes = (ms: number) => `${ms / 60_000} minutes`;
    expect(SECTION).toContain(
      `after its stale window: ${minutes(WATCHDOG_PREPARING_STALE_MS)} in a \`PREPARING_*\` phase, ${minutes(WATCHDOG_STALE_MS)} in the other phases`
    );
  });

  it("says that a job outside an audit run has no watchdog, and how to start each one again", () => {
    const outside = between(SECTION, "The watchdog covers only the audit runs in progress.", "\n\n");
    expect(outside).toContain("nothing puts it back on its queue");
    for (const job of [
      "the clone of a GitHub project",
      "the index of a graph retry",
      "the prompt step after such an index",
      "a single-domain re-audit",
    ]) {
      expect(outside).toContain(job);
    }
    expect(outside).toContain("**Retry indexing**");
  });

  it("lets a single-domain re-audit start again after the app's lock, in its default minutes", () => {
    const lockMs = Number(appDefault("AUDIT_ONE_LOCK_TTL_MS"));
    expect(lockMs).toBeGreaterThan(0);
    expect(SECTION).toContain(`after \`AUDIT_ONE_LOCK_TTL_MS\` (${lockMs / 60_000} minutes by default)`);
  });

  it("keeps the re-audit of the active job waiting for the old job's lock, because the job id is the same", () => {
    // The re-audit job id is made of the run and the domain. While the old job is
    // queued, a new re-audit of that domain adds nothing and nothing runs.
    const exception = between(SECTION, "One exception: the re-audit of the `active` job from step 6.", "\n\n");
    expect(exception).toContain("Its job id is made of the run and the domain");
    expect(exception).toContain("the queue keeps the old job and adds nothing");
    expect(exception).toContain("when the job lock ends (4 to 8 hours)");
  });

  it("says that the old version fails a new job and marks its run FAILED on a rollback", () => {
    const rollback = between(SECTION, "To roll back across this change", "\n\n");
    expect(rollback).toContain("empty the queues first, with the new version running");
    expect(rollback).toContain("the old dead-letter handler marks its run `FAILED`");
  });
});

describe("a new AUTH_SECRET before the update", () => {
  it("backs up before the change, so the backup keeps the old secret with its data", () => {
    expect(AUTH_SECRET_ITEM).toContain("Back up before you change it");
    expect(AUTH_SECRET_ITEM).toContain("so the backup keeps the old `AUTH_SECRET` with the data it encrypted");
  });

  it("renames that backup, because the backup of Update writes over the same names", () => {
    // The backup writes the env copy under one fixed name and the dump under the
    // date: a later backup on any day replaces the env copy, on the same day the dump.
    const envCopy = BACKUP.match(/cp -p \.env\.production (\S+)/)?.[1];
    expect(envCopy).toBe(".env.production.backup");
    expect(BACKUP).toContain('> "vibeaudit-$day.dump"');
    expect(AUTH_SECRET_ITEM).toContain(
      "The backup at the start of [Update](#update) writes the same env file name on any day, and the same dump name on the same day"
    );
    expect(AUTH_SECRET_ITEM).toContain("give the three files of that backup new names");
    for (const name of [
      "`vibeaudit-<date>-old-secret.dump`",
      "`.env.production.old-secret`",
      "`vibeaudit-<date>-old-secret.commit`",
    ]) {
      expect(AUTH_SECRET_ITEM).toContain(name);
      expect(BACKUP).not.toContain(name.replaceAll("`", "").replace("<date>", "$day"));
    }
  });
});

describe("the consequences of the signature change", () => {
  it("bounds the recovery of a refused job by the watchdog's retry limit, in its own words", () => {
    const words = NUMBER_WORDS[WATCHDOG_MAX_RETRIES];
    expect(CONSEQUENCES).toContain(`That costs one of the ${words} recoveries.`);
    expect(CONSEQUENCES).toContain("A run with no recovery left ends `FAILED` (`Watchdog: max retries exceeded`).");
    // The runbook gives the operator the same message.
    expect(SECTION).toContain("with the error `Watchdog: max retries exceeded`");
  });

  it("says that a job outside a run in progress has no watchdog", () => {
    expect(CONSEQUENCES).toContain("A job outside an audit run in progress has no watchdog");
    expect(CONSEQUENCES).toContain("are refused and not retried");
  });

  it("names the error and the dead-letter log that a refused job leaves, as the code writes them", async () => {
    // A job signed with another secret: right format, wrong HMAC.
    const job = {
      id: "j1",
      name: "audit-run-1",
      queueName: "audit-runs",
      data: { auditRunId: "run-1", __sig: "a".repeat(64) },
      attemptsMade: 1,
      opts: { attempts: 1 },
    };

    const refusal = await withEnforcement(() => {
      try {
        readSignedJobData(job, "AuditWorker");
      } catch (error) {
        return (error as Error).message;
      }
      return null;
    });
    expect(refusal).not.toBeNull();
    expect(CONSEQUENCES).toContain(`Each refused job fails with the error \`${refusal}\``);

    await withEnforcement(() =>
      handleDeadLetteredJob({
        job: job as unknown as Job,
        queue: "audit-runs",
        failedPhase: "AUDIT",
        error: new Error(String(refusal)),
      })
    );
    expect(runUpdateMany).not.toHaveBeenCalled();
    const [event, fields] = logWarn.mock.calls.at(-1) as [string, Record<string, unknown>];
    expect(fields.signatureValid).toBe(false);
    expect(CONSEQUENCES).toContain(`the dead-letter handler logs \`${event}\` with \`signatureValid: false\``);
  });
});

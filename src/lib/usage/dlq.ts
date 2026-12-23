import { randomBytes } from "node:crypto";

import { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { isPrismaKnownError, uniqueViolationFields, type PrismaKnownError } from "@/lib/prisma-errors";
import { getRedisConnection } from "@/lib/queue/client";
import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";

// Redis list holding api_usage rows that failed to persist. recordUsage never
// blocks the audit, so a transient DB failure parks the ledger row here instead
// of losing it silently. The retention worker drains it back.
export const USAGE_DLQ_KEY = "usage:dlq";
// The row the drain is writing. A crash leaves it here; the next drain moves it
// back to the queue before it starts.
export const USAGE_DLQ_PROCESSING_KEY = "usage:dlq:processing";
// Rows that failed USAGE_DLQ_MAX_ATTEMPTS drains, or that cannot be read. Only
// an operator empties this list.
export const USAGE_DLQ_DEAD_KEY = "usage:dlq:dead";
// One attempt per drain, and the retention job drains once a day.
export const USAGE_DLQ_MAX_ATTEMPTS = 5;
// The shared Redis client retries a command forever while it reconnects, so an
// rpush can hang. recordUsage gives up after this and logs the row instead.
export const USAGE_DLQ_PUSH_TIMEOUT_MS = 5_000;

const DEFAULT_DRAIN_LIMIT = 100;

// The shared Redis client waits forever for a lost server, so every drain
// command gets a deadline and the retention job always finishes. A command that
// still runs after its deadline leaves each row on the queue, in processing or
// on the dead list, all states the next drain starts from.
function drainCommand<T>(command: Promise<T>): Promise<T> {
  return withTimeout(command, REDIS_TIMEOUT_MS);
}

// Runs the command that takes a row out of the drain for good, then logs the
// row's event. The server can run a command and lose the reply, so a failed
// command logs the event too, marked unconfirmed, before its error goes on: the
// operator who reads the dead list always has the row's fields.
async function lastMove(
  command: Promise<unknown>,
  logEvent: (confirmation: { unconfirmed?: true; redisError?: string }) => void
): Promise<void> {
  try {
    await drainCommand(command);
  } catch (redisFailure) {
    logEvent({ unconfirmed: true, redisError: errorMessage(redisFailure) });
    throw redisFailure;
  }
  logEvent({});
}

// Removes ARGV[1] from KEYS[1] and, only when it was there, appends ARGV[2] to
// KEYS[2], in one step. When the value is gone, another drain moved it, and this
// drain leaves the row alone.
const REPLACE_LUA = `
local removed = redis.call('LREM', KEYS[1], 1, ARGV[1])
if removed == 1 then
  redis.call('RPUSH', KEYS[2], ARGV[2])
end
return removed
`;

// Wire serialization of an api_usage row. costUsd is a Decimal; we store it as a
// string and rebuild it on drain so no precision is lost through JSON. `id` and
// `createdAt` (ISO, the time of the call) are set before the first write, so a
// replay writes the same row; `attempts` counts the failed drains.
export interface UsageDlqRecord {
  id: string;
  createdAt: string;
  attempts: number;
  userId: string;
  projectId: string | null;
  auditRunId: string | null;
  auditResultId: string | null;
  model: string;
  kind: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  costUsd: string;
  metadata: Prisma.InputJsonValue | null;
}

// A row parked before rows had an id, a call time and an attempt counter.
type ParkedRecord = Omit<UsageDlqRecord, "id" | "createdAt" | "attempts"> &
  Partial<Pick<UsageDlqRecord, "id" | "createdAt" | "attempts">>;

/**
 * A new api_usage id, in the shape of Prisma's `cuid()`: "c", the time in base
 * 36, then random characters, 25 in all. recordUsage makes it before the first
 * write, so every copy of the row carries the same primary key.
 */
export function newUsageRowId(): string {
  const time = Date.now().toString(36).padStart(8, "0").slice(-8);
  return `c${time}${randomBytes(8).toString("hex")}`;
}

/**
 * The full row as log fields, so an operator can insert it by hand. The token
 * counts are named `input`, `output`, `cacheRead` and `cacheCreation`: the
 * logger redacts any field whose name contains "token".
 */
export function usageRowLogFields(record: UsageDlqRecord): Record<string, unknown> {
  return {
    id: record.id,
    userId: record.userId,
    projectId: record.projectId,
    auditRunId: record.auditRunId,
    auditResultId: record.auditResultId,
    kind: record.kind,
    model: record.model,
    input: record.inputTokens,
    output: record.outputTokens,
    cacheRead: record.cacheReadTokens,
    cacheCreation: record.cacheCreationTokens,
    cost: record.costUsd,
    metadata: record.metadata,
    createdAt: record.createdAt,
    attempts: record.attempts,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Park a failed ledger write on the Redis dead-letter list. This is best-effort:
 * if Redis is down or does not answer within USAGE_DLQ_PUSH_TIMEOUT_MS, the full
 * row goes to the error log and the call returns. recordUsage must never throw
 * and never block the audit, even when both the DB and Redis are unavailable.
 */
export async function pushToUsageDlq(record: UsageDlqRecord): Promise<void> {
  try {
    const redis = getRedisConnection();
    await withTimeout(redis.rpush(USAGE_DLQ_KEY, JSON.stringify(record)), USAGE_DLQ_PUSH_TIMEOUT_MS);
  } catch (error) {
    log.error("usage_dlq_push_failed", {
      error: errorMessage(error),
      ...usageRowLogFields(record),
    });
  }
}

type ParseResult = { record: ParkedRecord } | { error: string };

function parseParked(raw: string): ParseResult {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return { error: errorMessage(error) };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { error: "not an object" };
  }
  const record = value as Partial<ParkedRecord>;
  if (typeof record.userId !== "string" || typeof record.costUsd !== "string") {
    return { error: "no userId or costUsd" };
  }
  return { record: record as ParkedRecord };
}

// A row parked before ids existed gets its id, the drain time and attempts 0,
// once. The drain stores the completed payload before it writes the row, so a
// crash after the write replays the same id.
function completeRecord(parked: ParkedRecord, now: Date): UsageDlqRecord {
  return {
    ...parked,
    id: typeof parked.id === "string" ? parked.id : newUsageRowId(),
    createdAt: typeof parked.createdAt === "string" ? parked.createdAt : now.toISOString(),
    attempts: typeof parked.attempts === "number" ? parked.attempts : 0,
  };
}

function isComplete(parked: ParkedRecord): parked is UsageDlqRecord {
  return (
    typeof parked.id === "string" &&
    typeof parked.createdAt === "string" &&
    typeof parked.attempts === "number"
  );
}

// The primary key of api_usage, as Postgres names it. @prisma/adapter-pg 7.10
// reports a primary-key violation by this name only, with no column list.
const API_USAGE_PRIMARY_KEY = "api_usage_pkey";

function violatedIndex(error: PrismaKnownError): string | undefined {
  const adapterError = error.meta?.driverAdapterError as
    | { cause?: { constraint?: { index?: unknown } } }
    | undefined;
  const index = adapterError?.cause?.constraint?.index;
  return typeof index === "string" ? index : undefined;
}

function isIdUniqueViolation(error: unknown): boolean {
  if (!isPrismaKnownError(error, "P2002")) return false;
  return (
    uniqueViolationFields(error).includes("id") || violatedIndex(error) === API_USAGE_PRIMARY_KEY
  );
}

type WriteOutcome =
  | { kind: "written" }
  | { kind: "already_written" }
  | { kind: "user_gone" }
  | { kind: "failed"; error: unknown };

async function writeRecord(record: UsageDlqRecord): Promise<WriteOutcome> {
  try {
    await prisma.apiUsage.create({
      data: {
        id: record.id,
        userId: record.userId,
        projectId: record.projectId,
        auditRunId: record.auditRunId,
        auditResultId: record.auditResultId,
        model: record.model,
        kind: record.kind,
        inputTokens: record.inputTokens,
        outputTokens: record.outputTokens,
        cacheReadTokens: record.cacheReadTokens,
        cacheCreationTokens: record.cacheCreationTokens,
        costUsd: new Prisma.Decimal(record.costUsd),
        metadata: record.metadata ?? undefined,
        createdAt: new Date(record.createdAt),
      },
    });
    return { kind: "written" };
  } catch (error) {
    // A unique violation on the id means an earlier drain wrote the row and
    // stopped before it removed it.
    if (isIdUniqueViolation(error)) {
      return { kind: "already_written" };
    }
    // A foreign-key violation is permanent, not transient: the likely cause is
    // the row's user having been GDPR-erased (hard-deleted) after this entry was
    // parked but before it drained. Retrying would fail forever.
    if (isPrismaKnownError(error, "P2003")) {
      return { kind: "user_gone" };
    }
    return { kind: "failed", error };
  }
}

/**
 * Drain up to `limit` parked rows back into api_usage. It first moves the rows a
 * crashed drain left in processing back to the queue. Then each row moves
 * atomically to processing (LMOVE), is written with its own id and createdAt, and
 * leaves processing only after the write. A unique violation on the id means an
 * earlier drain wrote it. A failed write puts the row back on the queue with one
 * more attempt; the last attempt moves it to the dead list. Each row is tried at
 * most once per drain. Returns counts for observability.
 */
export async function drainUsageDlq(
  limit: number = DEFAULT_DRAIN_LIMIT
): Promise<{ drained: number; failed: number }> {
  const redis = getRedisConnection();

  let recovered = 0;
  while ((await drainCommand(redis.lmove(USAGE_DLQ_PROCESSING_KEY, USAGE_DLQ_KEY, "RIGHT", "LEFT"))) !== null) {
    recovered++;
  }

  // A failed row goes back to the tail. Reading the length once keeps the drain
  // from reaching it again in the same pass.
  const rounds = Math.min(limit, await drainCommand(redis.llen(USAGE_DLQ_KEY)));

  let drained = 0;
  let failed = 0;
  let dead = 0;

  for (let i = 0; i < rounds; i++) {
    const raw: string | null = await drainCommand(
      redis.lmove(USAGE_DLQ_KEY, USAGE_DLQ_PROCESSING_KEY, "LEFT", "RIGHT")
    );
    if (raw === null) break;

    const parsed = parseParked(raw);
    if ("error" in parsed) {
      await lastMove(
        redis.eval(REPLACE_LUA, 2, USAGE_DLQ_PROCESSING_KEY, USAGE_DLQ_DEAD_KEY, raw, raw),
        (confirmation) =>
          log.error("usage_dlq_parse_failed", { error: parsed.error, list: USAGE_DLQ_DEAD_KEY, ...confirmation })
      );
      failed++;
      dead++;
      continue;
    }

    let record: UsageDlqRecord;
    let current = raw;
    if (isComplete(parsed.record)) {
      record = parsed.record;
    } else {
      record = completeRecord(parsed.record, new Date());
      const completed = JSON.stringify(record);
      const replaced = await drainCommand(
        redis.eval(REPLACE_LUA, 2, USAGE_DLQ_PROCESSING_KEY, USAGE_DLQ_PROCESSING_KEY, raw, completed)
      );
      if (replaced !== 1) {
        // Another drain moved the payload; it completes and writes the row.
        log.warn("usage_dlq_row_taken", { userId: record.userId, kind: record.kind });
        continue;
      }
      current = completed;
    }

    const outcome = await writeRecord(record);
    if (outcome.kind === "written" || outcome.kind === "already_written") {
      await drainCommand(redis.lrem(USAGE_DLQ_PROCESSING_KEY, 1, current));
      drained++;
      continue;
    }

    failed++;
    if (outcome.kind === "user_gone") {
      await lastMove(redis.lrem(USAGE_DLQ_PROCESSING_KEY, 1, current), (confirmation) =>
        log.warn("usage_dlq_dropped_fk_violation", {
          id: record.id,
          userId: record.userId,
          kind: record.kind,
          ...confirmation,
        })
      );
      continue;
    }

    const retried: UsageDlqRecord = { ...record, attempts: record.attempts + 1 };
    const fields = { error: errorMessage(outcome.error), ...usageRowLogFields(retried) };
    if (retried.attempts >= USAGE_DLQ_MAX_ATTEMPTS) {
      await lastMove(
        redis.eval(
          REPLACE_LUA,
          2,
          USAGE_DLQ_PROCESSING_KEY,
          USAGE_DLQ_DEAD_KEY,
          current,
          JSON.stringify(retried)
        ),
        (confirmation) => log.error("usage_dlq_dead", { ...fields, ...confirmation })
      );
      dead++;
    } else {
      await drainCommand(
        redis.eval(REPLACE_LUA, 2, USAGE_DLQ_PROCESSING_KEY, USAGE_DLQ_KEY, current, JSON.stringify(retried))
      );
      log.warn("usage_dlq_retry_failed", fields);
    }
  }

  if (drained > 0 || failed > 0 || recovered > 0) {
    log.info("[Retention] Usage DLQ drained", { drained, failed, dead, recovered });
  }

  return { drained, failed };
}

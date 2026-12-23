import { createHmac, timingSafeEqual } from "node:crypto";

import type { JobsOptions } from "bullmq";

import { validateEnv } from "@/lib/env";
import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import { log } from "@/lib/logger";

// An HMAC-SHA256 digest written as lowercase hex. The format is checked before
// the decode: Buffer.from(…, "hex") stops at the first bad character, so a valid
// signature followed by other characters would otherwise pass.
const SIGNATURE_PATTERN = /^[a-f0-9]{64}$/;
// Kept local (not imported from @/lib/env) so this module stays self-contained
// and does not couple to the env module's export surface — many test files mock
// @/lib/env with only `validateEnv`. The value is public. This fallback signs
// only under NODE_ENV=test; in every other environment an env validation error
// goes up. The env schema's development default is the same value, so an
// unset QUEUE_SIGNING_SECRET signs with it in development too.
const FALLBACK_QUEUE_SIGNING_SECRET =
  "dev-queue-signing-secret-change-before-production";

export type SignedJobData<T extends object> = T & { __sig: string };

export interface QueueJobLike<T> {
  id?: string;
  name?: string;
  queueName?: string;
  data: T;
}

function booleanFromProcessEnv(value: string | undefined): boolean {
  if (!value) return false;
  return ["true", "1", "yes", "on"].includes(value.trim().toLowerCase());
}

function getQueueSigningConfig(): {
  secret: string;
  enforce: boolean;
} {
  try {
    const env = validateEnv();
    return {
      secret: env.QUEUE_SIGNING_SECRET ?? FALLBACK_QUEUE_SIGNING_SECRET,
      enforce: Boolean(env.QUEUE_SIGNING_ENFORCE),
    };
  } catch (error) {
    if (process.env.NODE_ENV !== "test") throw error;
    return {
      secret: process.env.QUEUE_SIGNING_SECRET ?? FALLBACK_QUEUE_SIGNING_SECRET,
      enforce: booleanFromProcessEnv(process.env.QUEUE_SIGNING_ENFORCE),
    };
  }
}

// The most nested object and array levels a job's data may have, the data object
// included. Job data in this app is a few levels deep. JSON.parse accepts data
// far deeper than the recursive canonical form below can follow, so a job read
// back from Redis could overflow the stack in every reader. Sign refuses such
// data and verify reads it as not signed, before canonicalizing.
export const MAX_JOB_DATA_DEPTH = 64;

// An explicit stack, not recursion: it must survive the data it measures.
function exceedsMaxDepth(data: object): boolean {
  const pending: Array<{ value: unknown; level: number }> = [{ value: data, level: 1 }];
  for (let entry = pending.pop(); entry; entry = pending.pop()) {
    const { value, level } = entry;
    if (value === null || typeof value !== "object" || value instanceof Date) continue;
    if (level > MAX_JOB_DATA_DEPTH) return true;
    for (const child of Object.values(value)) {
      pending.push({ value: child, level: level + 1 });
    }
  }
  return false;
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;

  if (value instanceof Date) return value.toISOString();

  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }

  const record = value as Record<string, unknown>;
  // The accumulator has no prototype. On a plain {} a "__proto__" key from
  // JSON.parse would hit the prototype setter and drop out of the signed bytes.
  return Object.keys(record)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      const item = record[key];
      if (typeof item !== "undefined") {
        acc[key] = canonicalize(item);
      }
      return acc;
    }, Object.create(null) as Record<string, unknown>);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

// The signed bytes are the envelope { queue, name, data }: a payload signed for
// one queue, or under one job name, does not verify on another. Only the
// top-level __sig is left out; a nested __sig is signed like any other key.
function signatureFor(queueName: string, jobName: string, data: object): string {
  const { secret } = getQueueSigningConfig();
  return createHmac("sha256", secret)
    .update(
      canonicalJson({ queue: queueName, name: jobName, data: stripJobSignature(data) })
    )
    .digest("hex");
}

export function signJobData<T extends object>(
  queueName: string,
  jobName: string,
  data: T
): SignedJobData<T> {
  const unsigned = stripJobSignature(data);
  if (exceedsMaxDepth(unsigned)) throw new Error("job_data_too_deep");
  return {
    ...unsigned,
    __sig: signatureFor(queueName, jobName, unsigned),
  } as SignedJobData<T>;
}

export function verifyJob(job: QueueJobLike<unknown>): boolean {
  const { data, queueName, name } = job;
  if (!data || typeof data !== "object") return false;
  if (typeof queueName !== "string" || queueName.length === 0) return false;
  if (typeof name !== "string" || name.length === 0) return false;

  const signature = (data as Record<string, unknown>).__sig;
  if (typeof signature !== "string" || !SIGNATURE_PATTERN.test(signature)) {
    return false;
  }
  if (exceedsMaxDepth(data)) return false;

  const expected = Buffer.from(signatureFor(queueName, name, data), "hex");
  const actual = Buffer.from(signature, "hex");

  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

// Job data counts only when the signature verifies, or when enforcement is off.
export function isTrustedJob(job: QueueJobLike<unknown>): boolean {
  return verifyJob(job) || !getQueueSigningConfig().enforce;
}

export function stripJobSignature<T extends object>(data: T): Omit<T, "__sig"> {
  const { __sig: _signature, ...rest } = data as T & { __sig?: string };
  void _signature;
  return rest;
}

export function readSignedJobData<T extends object>(
  job: QueueJobLike<T>,
  worker: string
): Omit<T, "__sig"> {
  const valid = verifyJob(job);
  if (!valid) {
    const { enforce } = getQueueSigningConfig();
    const metadata = {
      worker,
      jobId: job.id,
      jobName: job.name,
    };

    if (enforce) {
      throw new Error("queue_job_unsigned");
    }

    log.warn("queue_job_unsigned", metadata);
  }

  return stripJobSignature(job.data);
}

// The job is signed for queue.name. A queue without a name (a test double) still
// enqueues: its job never verifies, so it passes only with enforcement off.
export async function enqueueSigned<T extends object>(
  queue: {
    name: string;
    add(name: string, data: T, opts?: JobsOptions): Promise<unknown>;
  },
  name: string,
  data: T,
  opts?: JobsOptions
): Promise<void> {
  const signed = signJobData(queue.name, name, data);
  if (opts) {
    await queue.add(name, signed, opts);
    return;
  }

  await queue.add(name, signed);
}

// A handoff cannot keep the checkout locked while Redis reconnects. This
// bounds the wait, not delivery: a late job must still pass its entry guard.
// The watchdog tracks outstanding requests itself across the entire scan.
export const enqueueProjectJob: typeof enqueueSigned = (queue, name, data, opts) =>
  withTimeout(enqueueSigned(queue, name, data, opts), REDIS_TIMEOUT_MS);

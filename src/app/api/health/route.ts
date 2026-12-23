import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { getRedisConnection } from "@/lib/queue/client";
import { log } from "@/lib/logger";

// Two consumers, two depths:
//  - Liveness (default): a cheap 200 with no I/O for the container HEALTHCHECK.
//    A DB/Redis blip must NOT restart-loop the container.
//  - Readiness (`?ready=1`): SELECT 1 + Redis PING for the load balancer. Any
//    failure returns 503 so the LB drains the instance without killing it.
// The route is public, so one process runs at most one readiness check per
// READINESS_CACHE_MS. A failed check stays cached for the same time. No HTTP
// cache: every call gets the answer of this process.
// Every probe that arrives during a check waits for it, so a check has a
// deadline: a query that never answers (the pg pool and the shared Redis
// connection wait without a limit) counts as an error, not as a hang.
export const dynamic = "force-dynamic";

const READINESS_CACHE_MS = 1_000;
const READINESS_TIMEOUT_MS = 2_000;

type ProbeState = "ok" | "error";

interface Readiness {
  db: ProbeState;
  redis: ProbeState;
}

interface ReadinessEntry {
  check: Promise<Readiness>;
  // Infinity while the check runs: every request in that time shares it. The
  // check settles within READINESS_TIMEOUT_MS.
  expiresAt: number;
}

let readinessEntry: ReadinessEntry | null = null;

// Starts `probe` and rejects when it has not settled within
// READINESS_TIMEOUT_MS. The probe itself goes on; only this check stops waiting
// for it. A probe that throws before it returns a promise (opening the Redis
// connection reads the CA file) rejects here like any other failure.
async function withinDeadline<T>(probe: () => Promise<T>, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${name} did not answer within ${READINESS_TIMEOUT_MS} ms`)),
      READINESS_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([probe(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function checkReadiness(): Promise<Readiness> {
  const [dbResult, redisResult] = await Promise.allSettled([
    withinDeadline(() => prisma.$queryRaw`SELECT 1`, "database"),
    withinDeadline(() => getRedisConnection().ping(), "redis"),
  ]);

  const db = dbResult.status === "fulfilled" ? "ok" : "error";
  const redis = redisResult.status === "fulfilled" ? "ok" : "error";

  if (db === "error" || redis === "error") {
    const failure =
      dbResult.status === "rejected"
        ? dbResult.reason
        : redisResult.status === "rejected"
          ? redisResult.reason
          : undefined;

    log.error("health_check_degraded", {
      db,
      redis,
      error: failure instanceof Error ? failure.message : String(failure),
    });
  }

  return { db, redis };
}

function cachedReadiness(): Promise<Readiness> {
  if (readinessEntry && Date.now() < readinessEntry.expiresAt) {
    return readinessEntry.check;
  }

  const entry: ReadinessEntry = {
    check: checkReadiness(),
    expiresAt: Number.POSITIVE_INFINITY,
  };
  readinessEntry = entry;
  entry.check.then(
    () => {
      entry.expiresAt = Date.now() + READINESS_CACHE_MS;
    },
    () => {
      // The caller gets the same rejection. The next request runs a new check.
      if (readinessEntry === entry) readinessEntry = null;
    }
  );
  return entry.check;
}

export async function GET(request: NextRequest) {
  const ready = request.nextUrl.searchParams.get("ready");
  if (ready !== "1") {
    return NextResponse.json({ status: "ok" });
  }

  const { db, redis } = await cachedReadiness();

  if (db === "ok" && redis === "ok") {
    return NextResponse.json({ status: "ready", db, redis });
  }

  return NextResponse.json(
    { status: "degraded", db, redis },
    { status: 503 }
  );
}

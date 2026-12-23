import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { log } from "@/lib/logger";
import { isPrismaKnownError } from "@/lib/prisma-errors";

export async function getAuthSession() {
  const session = await auth();
  if (!session?.user?.id) return null;
  return session;
}

/**
 * True when the MIME essence of a Content-Type (the text before the first `;`,
 * trimmed, in lower case) is exactly `application/json`. A type that only
 * contains it, such as the CORS-safelisted `text/plain; a=application/json`,
 * does not pass: a browser sends that from any page without a preflight.
 */
export function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  const essence = value.split(";", 1)[0];
  return essence.trim().toLowerCase() === "application/json";
}

export async function parseBody(
  request: NextRequest
): Promise<{ data: unknown } | { error: NextResponse }> {
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return { error: badRequest("Content-Type must be application/json") };
  }
  try {
    const data = await request.json();
    return { data };
  } catch {
    return { error: badRequest("Invalid JSON body") };
  }
}

export function parsePagination(searchParams: URLSearchParams) {
  const rawPage = parseInt(searchParams.get("page") || "1", 10);
  const rawLimit = parseInt(searchParams.get("limit") || "20", 10);
  const page = Math.max(1, Number.isNaN(rawPage) ? 1 : rawPage);
  const limit = Math.min(100, Math.max(1, Number.isNaN(rawLimit) ? 20 : rawLimit));
  const skip = (page - 1) * limit;
  return { page, limit, skip };
}

export function parseSearch(searchParams: URLSearchParams) {
  return searchParams.get("search")?.trim() || undefined;
}

// ── Cursor (keyset) pagination ───────────────────────────────────────────────
// Additive to the offset `parsePagination` above; existing callers are untouched.
// Keyset on (createdAt DESC, id DESC): stable under concurrent inserts and
// soft-deletes, and drops the per-page count(*). Trade-off: no exact total — list
// UIs move to "load more", not "page X of N".

export interface CursorKey {
  createdAt: Date;
  id: string;
}

export const CURSOR_DEFAULT_LIMIT = 20;
export const CURSOR_MAX_LIMIT = 100;

/**
 * Encode a keyset into an opaque base64url cursor of `${createdAt.toISOString()}:${id}`.
 * base64url keeps it query-string-safe (no `+`, `/`, or `=` to percent-encode).
 */
export function encodeCursor(key: CursorKey): string {
  return Buffer.from(`${key.createdAt.toISOString()}:${key.id}`, "utf8").toString(
    "base64url"
  );
}

/**
 * Decode an opaque cursor back to `{ createdAt, id }`. Returns `null` for any
 * malformed input (bad base64, unparseable date, missing id) so callers fail open
 * to "start from the beginning" rather than erroring on a tampered cursor.
 *
 * `toISOString()` is fixed-format and ends at the first `Z`; the id is whatever
 * follows the `:` after it (ids carry no colons, so the time's colons are safe).
 */
export function decodeCursor(cursor: string): CursorKey | null {
  let raw: string;
  try {
    raw = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const zIdx = raw.indexOf("Z");
  if (zIdx < 0 || raw[zIdx + 1] !== ":") return null;
  const iso = raw.slice(0, zIdx + 1);
  const id = raw.slice(zIdx + 2);
  const createdAt = new Date(iso);
  if (!id || Number.isNaN(createdAt.getTime())) return null;
  return { createdAt, id };
}

/**
 * Parse `?cursor=&limit=` for keyset pagination. An absent or malformed cursor
 * yields `cursor: null` (page from the start). `limit` is clamped to
 * [1, CURSOR_MAX_LIMIT]. Query the DB with `take: limit + 1` so `buildCursorPage`
 * can compute `hasMore` without a `count(*)`.
 */
export function parseCursor(searchParams: URLSearchParams): {
  cursor: CursorKey | null;
  limit: number;
} {
  const rawLimit = parseInt(
    searchParams.get("limit") || String(CURSOR_DEFAULT_LIMIT),
    10
  );
  const limit = Math.min(
    CURSOR_MAX_LIMIT,
    Math.max(1, Number.isNaN(rawLimit) ? CURSOR_DEFAULT_LIMIT : rawLimit)
  );
  const rawCursor = searchParams.get("cursor");
  const cursor = rawCursor ? decodeCursor(rawCursor) : null;
  return { cursor, limit };
}

/**
 * Slice a `take: limit + 1` keyset result into a page. The extra row (if present)
 * is what tells us `hasMore`; it is trimmed off and the last kept row becomes the
 * `nextCursor`. No `count(*)` anywhere.
 */
export function buildCursorPage<T extends CursorKey>(
  rows: T[],
  limit: number
): { items: T[]; nextCursor: string | null; hasMore: boolean } {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(last) : null;
  return { items, nextCursor, hasMore };
}

export function success<T>(data: T, status = 200) {
  return NextResponse.json(data, { status });
}

export function unauthorized() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

export function notFound(resource = "Resource") {
  return NextResponse.json(
    { error: `${resource} not found` },
    { status: 404 }
  );
}

export function badRequest(message: string, errors?: unknown) {
  return NextResponse.json({ error: message, errors }, { status: 400 });
}

export function payloadTooLarge() {
  return NextResponse.json({ error: "PAYLOAD_TOO_LARGE" }, { status: 413 });
}

export function tooManyRequests(retryAfterSec: number) {
  const seconds = Math.max(0, Math.ceil(retryAfterSec));
  return NextResponse.json(
    { error: "Too many requests", retryAfterMs: seconds * 1000 },
    {
      status: 429,
      headers: {
        "Retry-After": String(seconds),
      },
    }
  );
}

export function paymentRequired(
  reason: "CAP_EXCEEDED",
  details: {
    currentSpend: number;
    effectiveCap: number;
    projectedCost: number;
    projected: number;
    cycleEnd: string;
  }
) {
  return NextResponse.json(
    { error: "Project cap exceeded", code: reason, details },
    { status: 402 }
  );
}

export function forbidden(message = "Forbidden") {
  return NextResponse.json({ error: message }, { status: 403 });
}

export function conflict(message: string, extra?: Record<string, unknown>) {
  return NextResponse.json({ error: message, ...(extra ?? {}) }, { status: 409 });
}

export function serviceUnavailable(message: string, extra?: Record<string, unknown>) {
  return NextResponse.json({ error: message, ...(extra ?? {}) }, { status: 503 });
}

/**
 * Maps known Prisma error codes to the right HTTP response so routes don't turn
 * a not-found into a 500. Safe drop-in for a catch block: any non-Prisma or
 * unmapped error falls through to `serverError`. The error is recognized by shape
 * (`isPrismaKnownError`), so a client from another bundle's Prisma runtime copy
 * still maps.
 *
 *   P2025 (record not found)         → 404
 *   P2002 (unique constraint)        → 409
 *   P2003 (foreign-key constraint)   → 409
 */
export function prismaErrorResponse(error: unknown, context?: string) {
  if (isPrismaKnownError(error)) {
    switch (error.code) {
      case "P2025":
        return notFound();
      case "P2002":
        return conflict("Resource already exists");
      case "P2003":
        return conflict("Foreign key constraint violated");
    }
  }
  return serverError(error, context);
}

export function serverError(
  error: unknown,
  context?: string,
  meta?: Record<string, unknown>
) {
  const message = error instanceof Error ? error.message : "Unknown error";
  const stack = error instanceof Error ? error.stack : undefined;
  log.error(`Server error${context ? ` in ${context}` : ""}`, {
    error: message,
    ...(stack && { stack }),
    ...meta,
  });
  return NextResponse.json(
    { error: "Internal server error" },
    { status: 500 }
  );
}

import { describe, expect, it, vi } from "vitest";

// helpers.ts pulls in @/lib/auth (next-auth) at module load; stub it so this pure
// pagination unit can import the helpers without booting the auth/next runtime.
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), apiCall: vi.fn(), apiError: vi.fn(), auth: vi.fn() },
}));

import {
  buildCursorPage,
  decodeCursor,
  encodeCursor,
  parseCursor,
  CURSOR_DEFAULT_LIMIT,
  CURSOR_MAX_LIMIT,
  type CursorKey,
} from "@/lib/api/helpers";

// Keyset cursor pagination. Additive to offset parsePagination; the cursor is
// an opaque base64url of `${createdAt.toISOString()}:${id}`, queries take limit+1 to
// detect hasMore without count(*), and malformed cursors fail open to "from the start".

const key = (iso: string, id: string): CursorKey => ({ createdAt: new Date(iso), id });

describe("encode/decode cursor", () => {
  it("round-trips a keyset through base64url", () => {
    const original = key("2026-06-23T12:00:00.000Z", "cmq1i1ruy00010r6dh23gss0u");
    const decoded = decodeCursor(encodeCursor(original));
    expect(decoded).not.toBeNull();
    expect(decoded!.id).toBe(original.id);
    expect(decoded!.createdAt.toISOString()).toBe(original.createdAt.toISOString());
  });

  it("keeps the id intact even though the ISO timestamp contains colons", () => {
    const decoded = decodeCursor(encodeCursor(key("2026-01-02T03:04:05.678Z", "abc:no:colons-in-id")));
    // ids never carry colons in this codebase (cuid); the time's colons must not confuse the split.
    expect(decoded!.id).toBe("abc:no:colons-in-id");
  });

  it("returns null for a malformed cursor (garbage / unparseable date / missing id)", () => {
    expect(decodeCursor("!!!not-base64!!!")).toBeNull();
    expect(decodeCursor(Buffer.from("no-z-marker-here", "utf8").toString("base64url"))).toBeNull();
    expect(decodeCursor(Buffer.from("2026-06-23T12:00:00.000Z:", "utf8").toString("base64url"))).toBeNull();
  });
});

describe("parseCursor", () => {
  it("defaults to no cursor and the default limit when params are absent", () => {
    const { cursor, limit } = parseCursor(new URLSearchParams());
    expect(cursor).toBeNull();
    expect(limit).toBe(CURSOR_DEFAULT_LIMIT);
  });

  it("clamps the limit to [1, CURSOR_MAX_LIMIT]", () => {
    expect(parseCursor(new URLSearchParams("limit=0")).limit).toBe(1);
    expect(parseCursor(new URLSearchParams("limit=9999")).limit).toBe(CURSOR_MAX_LIMIT);
    expect(parseCursor(new URLSearchParams("limit=abc")).limit).toBe(CURSOR_DEFAULT_LIMIT);
  });

  it("decodes a valid cursor and ignores a malformed one (fail open)", () => {
    const valid = encodeCursor(key("2026-06-23T12:00:00.000Z", "id-1"));
    expect(parseCursor(new URLSearchParams(`cursor=${valid}`)).cursor?.id).toBe("id-1");
    expect(parseCursor(new URLSearchParams("cursor=garbage")).cursor).toBeNull();
  });
});

describe("buildCursorPage", () => {
  const rows = (n: number): CursorKey[] =>
    Array.from({ length: n }, (_, i) => key(`2026-06-23T12:00:0${i % 10}.000Z`, `id-${i}`));

  it("emits nextCursor and hasMore=true when the limit+1-th row is present", () => {
    const fetched = rows(6); // queried take: limit + 1 = 6 for limit 5
    const page = buildCursorPage(fetched, 5);
    expect(page.items).toHaveLength(5);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe(encodeCursor(fetched[4]));
  });

  it("emits hasMore=false and no nextCursor on the last page", () => {
    const fetched = rows(3); // fewer than limit + 1
    const page = buildCursorPage(fetched, 5);
    expect(page.items).toHaveLength(3);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
  });

  it("handles an empty result", () => {
    const page = buildCursorPage([], 5);
    expect(page.items).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
  });
});

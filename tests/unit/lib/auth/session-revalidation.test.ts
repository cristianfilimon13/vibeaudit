import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JWT } from "next-auth/jwt";
import { UserRole } from "@/generated/prisma";

const mockWarn = vi.hoisted(() => vi.fn());
const mockAuth = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { warn: mockWarn, info: vi.fn(), error: vi.fn(), auth: mockAuth },
}));

import { SESSION_REVALIDATE_MS } from "@/lib/auth/session-constants";
import {
  isClaimsCheckDue,
  revalidateSessionToken,
  type SessionUserRow,
} from "@/lib/auth/session-revalidation";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const DUE = NOW - SESSION_REVALIDATE_MS - 1;
const FRESH = NOW - 60_000;

function adminToken(overrides: Partial<JWT> = {}): JWT {
  return {
    sub: "u1",
    id: "u1",
    email: "admin@example.com",
    role: UserRole.ADMIN,
    isSuperAdmin: true,
    sessionVersion: 0,
    claimsCheckedAt: DUE,
    ...overrides,
  };
}

type ReadUser = (id: string) => Promise<SessionUserRow | null>;

function reader(row: SessionUserRow | null) {
  return vi.fn<ReadUser>(async () => row);
}

describe("isClaimsCheckDue", () => {
  it("is due when the token has no check time", () => {
    expect(isClaimsCheckDue(undefined, NOW)).toBe(true);
    expect(isClaimsCheckDue(null, NOW)).toBe(true);
  });

  it("is due when the check time is not a finite number", () => {
    expect(isClaimsCheckDue(Number.NaN, NOW)).toBe(true);
    expect(isClaimsCheckDue(Number.POSITIVE_INFINITY, NOW)).toBe(true);
    expect(isClaimsCheckDue(String(FRESH), NOW)).toBe(true);
  });

  // The clock moved back: a check time in the future never extends the window.
  it("is due when the check time is in the future", () => {
    expect(isClaimsCheckDue(NOW + 1, NOW)).toBe(true);
  });

  it("is not due exactly at the window", () => {
    expect(isClaimsCheckDue(NOW - SESSION_REVALIDATE_MS, NOW)).toBe(false);
  });

  it("is due 1 ms past the window", () => {
    expect(isClaimsCheckDue(NOW - SESSION_REVALIDATE_MS - 1, NOW)).toBe(true);
  });

  it("is not due inside the window, the check time included", () => {
    expect(isClaimsCheckDue(FRESH, NOW)).toBe(false);
    expect(isClaimsCheckDue(NOW, NOW)).toBe(false);
  });
});

describe("revalidateSessionToken", () => {
  beforeEach(() => {
    mockWarn.mockReset();
    mockAuth.mockReset();
  });

  it("closes a token without a session version, without a read", async () => {
    const readUser = reader({ role: UserRole.ADMIN, isSuperAdmin: true, sessionVersion: 0 });
    const legacy = adminToken();
    delete legacy.sessionVersion;

    expect(await revalidateSessionToken(legacy, NOW, readUser)).toBeNull();
    expect(
      await revalidateSessionToken(
        adminToken({ sessionVersion: "0" as unknown as number }),
        NOW,
        readUser
      )
    ).toBeNull();
    expect(readUser).not.toHaveBeenCalled();
    expect(mockAuth).toHaveBeenCalledWith("session_closed", {
      userId: "u1",
      reason: "no_session_version",
    });
  });

  it("closes a token without a session version even when its check is not due", async () => {
    const readUser = reader({ role: UserRole.ADMIN, isSuperAdmin: true, sessionVersion: 0 });
    const legacy = adminToken({ claimsCheckedAt: FRESH });
    delete legacy.sessionVersion;

    expect(await revalidateSessionToken(legacy, NOW, readUser)).toBeNull();
  });

  it("returns the token unchanged, without a read, while the check is not due", async () => {
    const readUser = reader({ role: UserRole.USER, isSuperAdmin: false, sessionVersion: 1 });
    const token = adminToken({ claimsCheckedAt: FRESH });

    expect(await revalidateSessionToken(token, NOW, readUser)).toBe(token);
    expect(readUser).not.toHaveBeenCalled();
  });

  it("takes role and isSuperAdmin from the row and stamps the check time", async () => {
    const readUser = reader({ role: UserRole.USER, isSuperAdmin: false, sessionVersion: 0 });

    const result = await revalidateSessionToken(adminToken(), NOW, readUser);

    expect(readUser).toHaveBeenCalledWith("u1");
    expect(result).toEqual({
      ...adminToken(),
      role: UserRole.USER,
      isSuperAdmin: false,
      claimsCheckedAt: NOW,
    });
  });

  it("grants a right the row gained since the last check", async () => {
    const readUser = reader({ role: UserRole.ADMIN, isSuperAdmin: true, sessionVersion: 3 });
    const token = adminToken({
      role: UserRole.USER,
      isSuperAdmin: false,
      sessionVersion: 3,
    });

    expect(await revalidateSessionToken(token, NOW, readUser)).toMatchObject({
      role: UserRole.ADMIN,
      isSuperAdmin: true,
      sessionVersion: 3,
      claimsCheckedAt: NOW,
    });
  });

  it("reads the row when the token has no check time", async () => {
    const readUser = reader({ role: UserRole.USER, isSuperAdmin: false, sessionVersion: 0 });
    const token = adminToken();
    delete token.claimsCheckedAt;

    expect(await revalidateSessionToken(token, NOW, readUser)).toMatchObject({
      role: UserRole.USER,
      claimsCheckedAt: NOW,
    });
    expect(readUser).toHaveBeenCalledTimes(1);
  });

  it("reads the row when the check time is in the future", async () => {
    const readUser = reader({ role: UserRole.USER, isSuperAdmin: false, sessionVersion: 0 });

    expect(
      await revalidateSessionToken(adminToken({ claimsCheckedAt: NOW + 60_000 }), NOW, readUser)
    ).toMatchObject({ role: UserRole.USER, claimsCheckedAt: NOW });
    expect(readUser).toHaveBeenCalledTimes(1);
  });

  it("closes the session when the row is gone", async () => {
    expect(await revalidateSessionToken(adminToken(), NOW, reader(null))).toBeNull();
    expect(mockAuth).toHaveBeenCalledWith("session_closed", {
      userId: "u1",
      reason: "user_row_missing",
    });
  });

  it("closes the session when the row has another version, and never adopts it", async () => {
    const higher = reader({ role: UserRole.ADMIN, isSuperAdmin: true, sessionVersion: 1 });
    const lower = reader({ role: UserRole.ADMIN, isSuperAdmin: true, sessionVersion: 0 });

    expect(await revalidateSessionToken(adminToken(), NOW, higher)).toBeNull();
    expect(
      await revalidateSessionToken(adminToken({ sessionVersion: 1 }), NOW, lower)
    ).toBeNull();
    expect(mockAuth).toHaveBeenCalledTimes(2);
    expect(mockAuth).toHaveBeenCalledWith("session_closed", {
      userId: "u1",
      reason: "version_changed",
    });
  });

  it("keeps the session without its rights when the read fails, and leaves the check time", async () => {
    const readUser = vi.fn<ReadUser>(async () => {
      throw new TypeError("connection refused");
    });

    const result = await revalidateSessionToken(adminToken(), NOW, readUser);

    expect(result).toEqual({
      ...adminToken(),
      role: UserRole.USER,
      isSuperAdmin: false,
      claimsCheckedAt: DUE,
    });
    expect(mockWarn).toHaveBeenCalledWith("session_revalidation_failed", {
      userId: "u1",
      errorName: "TypeError",
    });
  });

  it("names a thrown non-Error by its type in the warning", async () => {
    const readUser = vi.fn<ReadUser>(async () => {
      throw "db down";
    });

    expect(await revalidateSessionToken(adminToken(), NOW, readUser)).toMatchObject({
      role: UserRole.USER,
      isSuperAdmin: false,
    });
    expect(mockWarn).toHaveBeenCalledWith("session_revalidation_failed", {
      userId: "u1",
      errorName: "string",
    });
  });

  it("does not change the token it was given", async () => {
    const token = adminToken();
    const before = structuredClone(token);

    await revalidateSessionToken(
      token,
      NOW,
      reader({ role: UserRole.USER, isSuperAdmin: false, sessionVersion: 0 })
    );

    expect(token).toEqual(before);
  });
});

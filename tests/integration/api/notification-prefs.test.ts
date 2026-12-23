import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockUserUpdate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
      update: (...args: unknown[]) => mockUserUpdate(...args),
    },
  },
}));

import { GET, PATCH } from "@/app/api/user/notification-prefs/route";

const session = { user: { id: "user-1" } };

// A preference that had no sender and left the schema. Stored rows may still
// carry it.
const RETIRED_KEY = "weeklyDigest";

function makePatchReq(body: object) {
  return new NextRequest("http://localhost/api/user/notification-prefs", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockUserFindUnique.mockResolvedValue({ notificationPrefs: null });
  mockUserUpdate.mockResolvedValue({});
});

describe("GET /api/user/notification-prefs", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("returns effective defaults for null prefs", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      emailOnRunComplete: true,
      emailOnRunFailed: true,
      emailOnSourceDisconnected: true,
    });
    expect(mockUserFindUnique).toHaveBeenCalledWith({
      where: { id: "user-1" },
      select: { notificationPrefs: true },
    });
  });

  it("leaves a retired key in the stored prefs out of the response", async () => {
    mockUserFindUnique.mockResolvedValue({
      notificationPrefs: { emailOnRunFailed: false, [RETIRED_KEY]: true },
    });

    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      emailOnRunComplete: true,
      emailOnRunFailed: false,
      emailOnSourceDisconnected: true,
    });
  });
});

describe("PATCH /api/user/notification-prefs", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await PATCH(makePatchReq({ emailOnRunComplete: false }));
    expect(res.status).toBe(401);
  });

  it("rejects invalid keys", async () => {
    const res = await PATCH(makePatchReq({ unknown: false }));
    expect(res.status).toBe(400);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it("rejects the retired key", async () => {
    const res = await PATCH(makePatchReq({ [RETIRED_KEY]: true }));
    expect(res.status).toBe(400);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it("merges and persists partial prefs", async () => {
    mockUserFindUnique.mockResolvedValue({
      notificationPrefs: { emailOnRunFailed: false },
    });

    const res = await PATCH(makePatchReq({ emailOnRunComplete: false }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      emailOnRunComplete: false,
      emailOnRunFailed: false,
      emailOnSourceDisconnected: true,
    });
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        notificationPrefs: {
          emailOnRunComplete: false,
          emailOnRunFailed: false,
          emailOnSourceDisconnected: true,
        },
      },
    });
  });

  it("drops a retired key from the stored prefs on the next save", async () => {
    mockUserFindUnique.mockResolvedValue({
      notificationPrefs: { [RETIRED_KEY]: true },
    });

    const res = await PATCH(makePatchReq({ emailOnRunComplete: false }));
    expect(res.status).toBe(200);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        notificationPrefs: {
          emailOnRunComplete: false,
          emailOnRunFailed: true,
          emailOnSourceDisconnected: true,
        },
      },
    });
  });

  it("allows disabling source disconnect emails", async () => {
    mockUserFindUnique.mockResolvedValue({
      notificationPrefs: {
        emailOnRunComplete: true,
        emailOnRunFailed: true,
        emailOnSourceDisconnected: true,
      },
    });

    const res = await PATCH(
      makePatchReq({ emailOnSourceDisconnected: false })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      emailOnRunComplete: true,
      emailOnRunFailed: true,
      emailOnSourceDisconnected: false,
    });
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        notificationPrefs: {
          emailOnRunComplete: true,
          emailOnRunFailed: true,
          emailOnSourceDisconnected: false,
        },
      },
    });
  });
});

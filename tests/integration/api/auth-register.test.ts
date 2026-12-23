/**
 * POST /api/auth/register through the real
 * bootstrap service, on an in-memory user table. The concurrency guarantee (the
 * advisory lock) is covered against real Postgres in
 * tests/db/auth/bootstrap-user.test.ts.
 */
import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const bcryptHash = vi.hoisted(() =>
  vi.fn<(password: string, cost: number) => Promise<string>>()
);

// The route asks for cost 12. One real cost-12 hash takes seconds on a loaded
// machine, past the 5 s test timeout. The test records the requested cost and
// hashes at cost 4; compare() reads the cost from the hash, so it still checks
// the real stored value.
vi.mock("bcryptjs", async (importOriginal) => {
  const actual = (await importOriginal<typeof import("bcryptjs")>()).default;
  bcryptHash.mockImplementation((password) => actual.hash(password, 4));
  return { default: { ...actual, hash: bcryptHash } };
});

const createUserSpy = vi.hoisted(() =>
  vi.fn<typeof import("@/lib/auth/bootstrap-user").createUserWithBootstrap>()
);

// The route runs the real service. The spy only counts the calls, so a test can
// check that a closed sign-up never reaches the service.
vi.mock("@/lib/auth/bootstrap-user", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/bootstrap-user")>();
  createUserSpy.mockImplementation(actual.createUserWithBootstrap);
  return { ...actual, createUserWithBootstrap: createUserSpy };
});

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

type UserRow = {
  id: string;
  email: string;
  name: string | null;
  password: string | null;
  image: string | null;
  role: "USER" | "ADMIN";
  isSuperAdmin: boolean;
  emailVerified: Date | null;
};

const db = vi.hoisted(() => ({
  users: [] as UserRow[],
  lockCalls: 0,
  // Runs when the service takes the lock: lets a test commit another sign-up
  // between the route's preflight and the decision under the lock.
  onLock: undefined as (() => void) | undefined,
  countError: undefined as Error | undefined,
}));

vi.mock("@/lib/prisma", () => {
  const tx = {
    $executeRaw: async () => {
      db.lockCalls += 1;
      db.onLock?.();
      return 1;
    },
    user: {
      findUnique: async ({ where }: { where: { email: string } }) =>
        db.users.find((user) => user.email === where.email) ?? null,
      count: async () => {
        if (db.countError) throw db.countError;
        return db.users.length;
      },
      create: async ({ data }: { data: Omit<UserRow, "id"> }) => {
        const row = { id: `user-${db.users.length + 1}`, ...data };
        db.users.push(row);
        return row;
      },
    },
    account: {
      create: async () => {
        throw new Error("no account expected on the credentials path");
      },
    },
  };
  return {
    prisma: {
      ...tx,
      $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
    },
  };
});

import { POST } from "@/app/api/auth/register/route";
import { log } from "@/lib/logger";

const originalAllowSignup = process.env.ALLOW_SIGNUP;

function registerRequest(body: unknown) {
  return new NextRequest("http://localhost/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const firstAccount = {
  name: "First Admin",
  email: " Admin@Example.COM ",
  password: "first-password",
};

const secondAccount = {
  name: "Second",
  email: "second@example.com",
  password: "second-password",
};

// An account that already exists, written straight to the table so the test
// starts with no bcrypt or service call on record.
function seedExistingAccount() {
  db.users.push({
    id: "user-existing",
    email: "admin@example.com",
    name: "First Admin",
    password: "stored-hash",
    image: null,
    role: "ADMIN",
    isSuperAdmin: true,
    emailVerified: new Date("2026-01-01T00:00:00.000Z"),
  });
}

beforeEach(() => {
  db.users = [];
  db.lockCalls = 0;
  db.onLock = undefined;
  db.countError = undefined;
  bcryptHash.mockClear();
  createUserSpy.mockClear();
  vi.mocked(log.auth).mockClear();
  delete process.env.ALLOW_SIGNUP;
});

afterEach(() => {
  if (originalAllowSignup === undefined) {
    delete process.env.ALLOW_SIGNUP;
  } else {
    process.env.ALLOW_SIGNUP = originalAllowSignup;
  }
});

describe("POST /api/auth/register", () => {
  it("returns 201 on an empty instance and makes that account the verified admin", async () => {
    const response = await POST(registerRequest(firstAccount));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ message: "Account created" });
    expect(db.lockCalls).toBe(1);
    expect(db.users).toHaveLength(1);

    const [admin] = db.users;
    expect(admin).toMatchObject({
      email: "admin@example.com",
      name: "First Admin",
      role: "ADMIN",
      isSuperAdmin: true,
    });
    expect(admin?.emailVerified).toBeInstanceOf(Date);
    expect(bcryptHash).toHaveBeenCalledWith("first-password", 12);
    expect(admin?.password).not.toBe("first-password");
    expect(await bcrypt.compare("first-password", admin!.password!)).toBe(true);
  });

  it("returns 403 SIGNUP_CLOSED for a second account when ALLOW_SIGNUP is unset, before it hashes the password", async () => {
    seedExistingAccount();

    const response = await POST(registerRequest(secondAccount));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "SIGNUP_CLOSED" });
    expect(bcryptHash).not.toHaveBeenCalled();
    expect(createUserSpy).not.toHaveBeenCalled();
    expect(db.lockCalls).toBe(0);
    expect(db.users).toHaveLength(1);
    expect(log.auth).toHaveBeenCalledWith("register_signup_refused", {
      reason: "SIGNUP_CLOSED",
      stage: "preflight",
    });
  });

  it("returns 403 SIGNUP_CLOSED after hashing when another sign-up takes the first account between the preflight and the lock", async () => {
    db.onLock = seedExistingAccount;

    const response = await POST(registerRequest(secondAccount));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "SIGNUP_CLOSED" });
    expect(bcryptHash).toHaveBeenCalledTimes(1);
    expect(createUserSpy).toHaveBeenCalledTimes(1);
    expect(db.users).toHaveLength(1);
    expect(db.users[0]?.id).toBe("user-existing");
  });

  it.each([
    ["an invalid email", { name: "A", email: "not-an-email", password: "long-enough" }, "Validation failed"],
    ["a body that is not JSON", "{not json", "Invalid JSON body"],
  ])("returns 400 for %s on a closed instance, before the sign-up check", async (_label, body, error) => {
    seedExistingAccount();

    const response = await POST(registerRequest(body));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error });
    expect(bcryptHash).not.toHaveBeenCalled();
    expect(createUserSpy).not.toHaveBeenCalled();
  });

  it("returns 500 without hashing when the sign-up check fails", async () => {
    db.countError = new Error("connection lost");

    const response = await POST(registerRequest(firstAccount));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal server error" });
    expect(bcryptHash).not.toHaveBeenCalled();
    expect(createUserSpy).not.toHaveBeenCalled();
  });

  it("creates a second account as USER when ALLOW_SIGNUP=true", async () => {
    process.env.ALLOW_SIGNUP = "true";
    await POST(registerRequest(firstAccount));

    const response = await POST(
      registerRequest({
        name: "Second",
        email: "second@example.com",
        password: "second-password",
      })
    );

    expect(response.status).toBe(201);
    expect(db.users[1]).toMatchObject({
      email: "second@example.com",
      role: "USER",
      isSuperAdmin: false,
    });
    expect(db.users[1]?.emailVerified).toBeInstanceOf(Date);
  });

  it("returns 403 SIGNUP_CLOSED for a registered email when registration is closed, so the answer does not reveal the email", async () => {
    await POST(registerRequest(firstAccount));

    const response = await POST(
      registerRequest({
        name: "Someone",
        email: "ADMIN@example.com",
        password: "another-password",
      })
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "SIGNUP_CLOSED" });
    expect(db.users).toHaveLength(1);
  });

  it("returns 400 for a registered email when ALLOW_SIGNUP=true", async () => {
    process.env.ALLOW_SIGNUP = "true";
    await POST(registerRequest(firstAccount));

    const response = await POST(
      registerRequest({
        name: "Someone",
        email: "ADMIN@example.com",
        password: "another-password",
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "Email already registered",
    });
    expect(db.users).toHaveLength(1);
  });

  it.each([
    ["a short password", { name: "A", email: "a@example.com", password: "short" }],
    ["an invalid email", { name: "A", email: "not-an-email", password: "long-enough" }],
    ["an empty name", { name: "", email: "a@example.com", password: "long-enough" }],
    ["a missing field", { email: "a@example.com", password: "long-enough" }],
  ])("returns 400 for %s without creating a row", async (_label, body) => {
    const response = await POST(registerRequest(body));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "Validation failed" });
    expect(db.users).toHaveLength(0);
    expect(db.lockCalls).toBe(0);
  });

  // bcrypt reads only the first 72 bytes. A longer password would be stored
  // cut, so the bytes after 72 would never be checked at sign-in.
  it.each([
    ["73 ASCII bytes", "x".repeat(73)],
    ["73 bytes in 37 characters", `${"é".repeat(36)}x`],
  ])("returns 400 with the password rule for %s, without hashing or creating a row", async (_label, password) => {
    const response = await POST(
      registerRequest({ name: "A", email: "a@example.com", password })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "Validation failed",
      errors: {
        fieldErrors: {
          password: [
            "Password must be at most 72 bytes (72 plain ASCII characters, fewer with accents or emoji).",
          ],
        },
      },
    });
    expect(bcryptHash).not.toHaveBeenCalled();
    expect(db.users).toHaveLength(0);
    expect(db.lockCalls).toBe(0);
  });

  it("accepts a password of exactly 72 bytes", async () => {
    const password = "é".repeat(36);

    const response = await POST(
      registerRequest({ name: "A", email: "a@example.com", password })
    );

    expect(response.status).toBe(201);
    expect(bcryptHash).toHaveBeenCalledWith(password, 12);
    expect(await bcrypt.compare(password, db.users[0]!.password!)).toBe(true);
  });

  it("returns 400 for a body that is not JSON", async () => {
    const response = await POST(registerRequest("{not json"));

    expect(response.status).toBe(400);
    expect(db.users).toHaveLength(0);
  });
});

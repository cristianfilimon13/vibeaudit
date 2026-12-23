/**
 * Two first registrations at once, through the register route, on a real
 * Postgres.
 *
 * The route's preflight (`isSignupOpen`) takes no lock, so on an empty
 * instance both requests pass it and both hash. The bootstrap service then
 * serializes the writes under `pg_advisory_xact_lock`: one request becomes the
 * admin, and the other must get the 403 of a closed registration, not a 400 or
 * a 500. bootstrap-user.test.ts covers the service alone; here the route maps
 * the service's answer.
 *
 * Each test starts from an empty `users` table and leaves it empty: the
 * first-account rule counts every row.
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as registerPOST } from "@/app/api/auth/register/route";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import { dbClient } from "../setup";

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The route hashes at cost 12: about 1 s per hash on an idle machine. Hash at
// cost 4 instead; the race is between the two writes, not the two hashes.
vi.mock("bcryptjs", async (importOriginal) => {
  const actual = (await importOriginal<typeof import("bcryptjs")>()).default;
  return {
    default: { ...actual, hash: (password: string) => actual.hash(password, 4) },
  };
});

// next-auth's Next.js entry cannot load under vitest's Node resolution (see
// oauth-bootstrap.test.ts). The register route reaches it only through the
// API helpers, and never calls it.
vi.mock("next-auth", () => ({
  default: () => ({
    handlers: { GET: vi.fn(), POST: vi.fn() },
    auth: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn(),
  }),
}));

// @/lib/auth loads the sign-in attempt limit, which needs Redis and next-auth's
// error classes; it has its own tests (auth-login-attempts.test.ts).
vi.mock("@/lib/auth/login-attempts", () => ({
  countLoginAttempt: vi.fn(async () => undefined),
  clearLoginAttempts: vi.fn(async () => undefined),
}));

const EMAIL_DOMAIN = "@register-parallel.test";
const originalAllowSignup = process.env.ALLOW_SIGNUP;

function register(name: string) {
  return registerPOST(
    new NextRequest("http://localhost:3135/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name,
        email: `${name}${EMAIL_DOMAIN}`,
        password: `${name}-password`,
      }),
    })
  );
}

describe.sequential("POST /api/auth/register, two first registrations at once (real Postgres)", () => {
  beforeEach(async () => {
    expect(await dbClient.user.count()).toBe(0);
    delete process.env.ALLOW_SIGNUP;
    vi.mocked(log.auth).mockClear();
  });

  afterEach(async () => {
    if (originalAllowSignup === undefined) {
      delete process.env.ALLOW_SIGNUP;
    } else {
      process.env.ALLOW_SIGNUP = originalAllowSignup;
    }
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("makes one admin and refuses the other with SIGNUP_CLOSED after the hash", async () => {
    const responses = await Promise.all([register("first"), register("second")]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 403]);
    const refused = responses.find((response) => response.status === 403);
    expect(await refused?.json()).toEqual({ error: "SIGNUP_CLOSED" });
    // Both passed the preflight: the refusal came from the locked write.
    expect(log.auth).not.toHaveBeenCalledWith(
      "register_signup_refused",
      expect.objectContaining({ stage: "preflight" })
    );
    const rows = await dbClient.user.findMany({
      where: { email: { endsWith: EMAIL_DOMAIN } },
      select: { role: true, isSuperAdmin: true },
    });
    expect(rows).toEqual([{ role: "ADMIN", isSuperAdmin: true }]);
  });
});

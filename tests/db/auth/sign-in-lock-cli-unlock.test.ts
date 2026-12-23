/**
 * The seam between the sign-in lock and the password reset CLI, on a real
 * Postgres and a real Redis. Credentials `authorize` (src/lib/auth.ts) counts
 * attempts per email and locks it for 15 minutes after ten; the owner's way out
 * is `npm run user:set-password`, which must clear that same count so the new
 * password works at once. Each side has its own tests against a mock or a
 * hand-written Redis key; here the sign-in side writes the lock and the CLI
 * clears it, with the email typed the way a person might type it.
 *
 * The test leaves the `users` table as it found it: the first-account rule
 * counts every row.
 */
import { createHash } from "node:crypto";
import { Readable, Writable } from "node:stream";

import IORedis from "ioredis";
import type { NextAuthConfig } from "next-auth";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { dbClient } from "../setup";

const captured = vi.hoisted(() => ({ config: null as NextAuthConfig | null }));

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The CLI hashes at cost 12: about 1 s per hash. Hash at cost 4 instead;
// compare() reads the cost from the stored hash, so authorize still checks the
// real stored value.
vi.mock("bcryptjs", async (importOriginal) => {
  const actual = (await importOriginal<typeof import("bcryptjs")>()).default;
  return {
    default: { ...actual, hash: (password: string) => actual.hash(password, 4) },
  };
});

// next-auth's Next.js entry cannot load under vitest's Node resolution (see
// oauth-bootstrap.test.ts). The test needs the config it receives, for the
// credentials authorize, and the real error class the lock throws.
vi.mock("next-auth", async () => {
  const { CredentialsSignin } = await import("@auth/core/errors");
  return {
    CredentialsSignin,
    default: (config: NextAuthConfig) => {
      captured.config = config;
      return {
        handlers: { GET: vi.fn(), POST: vi.fn() },
        auth: vi.fn(),
        signIn: vi.fn(),
        signOut: vi.fn(),
      };
    },
  };
});

// The dev Redis of docker compose (docker-compose.override.yml): no password.
const REDIS_URL = "redis://127.0.0.1:6382";

const EMAIL_DOMAIN = "@sign-in-lock-seam.test";
const EMAIL = `owner${EMAIL_DOMAIN}`;
// How the owner types the email at the login form.
const TYPED_AT_SIGN_IN = `Owner${EMAIL_DOMAIN}`;
const OLD_PASSWORD = "old-password-1";
const NEW_PASSWORD = "new-password-1";

// The key the sign-in side writes, so the case can clean up after itself.
const attemptsKey = `rl:login:${createHash("sha256").update(EMAIL).digest("hex")}`;

type Authorize = (credentials: Record<string, unknown>) => Promise<{ id: string } | null>;

function textSink() {
  const sink = { text: "", stream: null as unknown as Writable };
  sink.stream = new Writable({
    write(chunk, _encoding, callback) {
      sink.text += String(chunk);
      callback();
    },
  });
  return sink;
}

describe("sign-in lock → set-password unlock", () => {
  let authorize: Authorize;
  let redis: IORedis;
  let previousRedisUrl: string | undefined;

  beforeAll(async () => {
    // The limiter reads its URL on first use.
    previousRedisUrl = process.env.REDIS_URL;
    process.env.REDIS_URL = REDIS_URL;
    redis = new IORedis(REDIS_URL, { maxRetriesPerRequest: 1 });

    await import("@/lib/auth");
    const provider = captured.config?.providers.find(
      (candidate) => typeof candidate !== "function" && candidate.id === "credentials"
    ) as { options?: { authorize?: Authorize } } | undefined;
    // @auth/core's Credentials() keeps the user's config under `options`.
    if (!provider?.options?.authorize) {
      throw new Error("NextAuth was not configured with a credentials authorize");
    }
    authorize = provider.options.authorize;
  });

  beforeEach(async () => {
    const bcrypt = (await import("bcryptjs")).default;
    await redis.del(attemptsKey);
    await dbClient.user.create({
      data: {
        email: EMAIL,
        name: "Owner",
        password: await bcrypt.hash(OLD_PASSWORD, 4),
        emailVerified: new Date(),
      },
    });
  });

  afterEach(async () => {
    await redis.del(attemptsKey);
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  afterAll(async () => {
    const { closeRateLimitConnection } = await import("@/lib/rate-limit");
    const { prisma } = await import("@/lib/prisma");
    await closeRateLimitConnection(1_000);
    await prisma.$disconnect();
    await redis.quit();
    if (previousRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = previousRedisUrl;
  });

  it("lets the owner sign in with the new password at once, after ten failures locked the email", async () => {
    const { TooManyLoginAttempts } = await import("@/lib/auth/login-attempts");
    const { main: setPassword } = await import("../../../scripts/set-password");

    for (let attempt = 1; attempt <= 10; attempt++) {
      await expect(
        authorize({ email: TYPED_AT_SIGN_IN, password: "wrong-password" })
      ).resolves.toBeNull();
    }
    // Locked: even the right password is refused now.
    await expect(
      authorize({ email: TYPED_AT_SIGN_IN, password: OLD_PASSWORD })
    ).rejects.toBeInstanceOf(TooManyLoginAttempts);

    const stdout = textSink();
    const stderr = textSink();
    const code = await setPassword(["--email", ` ${EMAIL.toUpperCase()} `], {
      stdin: Readable.from([`${NEW_PASSWORD}\n`]),
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    expect(code, stderr.text).toBe(0);
    expect(stdout.text).toContain(`Password updated for ${EMAIL}.`);
    expect(stderr.text).not.toContain("Could not reset the sign-in attempt limit");

    const user = await authorize({ email: TYPED_AT_SIGN_IN, password: NEW_PASSWORD });
    expect(user?.id).toEqual(expect.any(String));
  }, 30_000);
});

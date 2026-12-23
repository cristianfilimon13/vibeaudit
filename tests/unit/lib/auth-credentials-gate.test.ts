import { beforeEach, describe, expect, it, vi } from "vitest";

interface ProviderConfig {
  id: string;
  options: Record<string, unknown>;
}

const captured = vi.hoisted(() => ({
  providers: [] as ProviderConfig[],
}));
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockCompare = vi.hoisted(() => vi.fn());

vi.mock("next-auth", () => ({
  default: (config: { providers: ProviderConfig[] }) => {
    captured.providers = config.providers;
    return {
      handlers: {},
      auth: vi.fn(),
      signIn: vi.fn(),
      signOut: vi.fn(),
    };
  },
}));

// The attempt limit needs Redis; it has its own tests (auth-login-attempts.test.ts).
vi.mock("@/lib/auth/login-attempts", () => ({
  countLoginAttempt: vi.fn(async () => undefined),
  clearLoginAttempts: vi.fn(async () => undefined),
}));

vi.mock("@auth/prisma-adapter", () => ({
  PrismaAdapter: () => ({}),
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ set: vi.fn() })),
}));

vi.mock("next-auth/providers/github", () => ({
  default: (options: Record<string, unknown>) => ({ id: "github", options }),
}));

vi.mock("next-auth/providers/credentials", () => ({
  default: (options: Record<string, unknown>) => ({
    id: "credentials",
    options,
  }),
}));

vi.mock("bcryptjs", () => ({
  default: {
    compare: (...args: unknown[]) => mockCompare(...args),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
    },
  },
}));

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

beforeEach(async () => {
  vi.resetModules();
  captured.providers = [];
  mockFindUnique.mockReset();
  mockCompare.mockReset();
  process.env.GITHUB_APP_CLIENT_ID = "github-client";
  process.env.GITHUB_APP_CLIENT_SECRET = "github-secret";
  await import("@/lib/auth");
});

describe("credentials authorize gate", () => {
  // Every refusal costs one bcrypt compare, like a real account, so the
  // response time does not show which emails exist. The compare runs on a
  // fixed cost-12 hash, never on the row's: even a match still refuses.
  it.each([
    ["an unknown email", null],
    [
      "a user without a password",
      {
        id: "user-1",
        email: "user@example.com",
        name: "User",
        role: "USER",
        isSuperAdmin: false,
        password: null,
        emailVerified: new Date("2026-06-12T00:00:00.000Z"),
      },
    ],
    [
      "a user whose emailVerified is null",
      {
        id: "user-1",
        email: "user@example.com",
        name: "User",
        role: "USER",
        isSuperAdmin: false,
        password: "hashed-password",
        emailVerified: null,
      },
    ],
  ])("runs one bcrypt compare and refuses %s", async (_label, row) => {
    mockFindUnique.mockResolvedValue(row);
    mockCompare.mockResolvedValue(true);
    const { countLoginAttempt } = await import("@/lib/auth/login-attempts");
    vi.mocked(countLoginAttempt).mockClear();

    const provider = captured.providers.find((entry) => entry.id === "credentials");
    const authorize = provider?.options.authorize as
      | ((credentials: Record<string, unknown>) => Promise<unknown>)
      | undefined;

    await expect(
      authorize?.({ email: "user@example.com", password: "secret" })
    ).resolves.toBeNull();
    expect(mockCompare).toHaveBeenCalledTimes(1);
    expect(mockCompare).toHaveBeenCalledWith(
      "secret",
      expect.stringMatching(/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/)
    );
    expect(countLoginAttempt).toHaveBeenCalledTimes(1);
    expect(countLoginAttempt).toHaveBeenCalledWith("user@example.com");
  });

  it("allows verified credentials users to sign in", async () => {
    mockFindUnique.mockResolvedValue({
      id: "user-1",
      email: "user@example.com",
      name: "User",
      role: "USER",
      isSuperAdmin: false,
      password: "hashed-password",
      emailVerified: new Date("2026-06-12T00:00:00.000Z"),
    });
    mockCompare.mockResolvedValue(true);

    const provider = captured.providers.find((entry) => entry.id === "credentials");
    const authorize = provider?.options.authorize as
      | ((credentials: Record<string, unknown>) => Promise<unknown>)
      | undefined;

    await expect(
      authorize?.({ email: "user@example.com", password: "secret" })
    ).resolves.toMatchObject({
      id: "user-1",
      email: "user@example.com",
    });
    expect(mockCompare).toHaveBeenCalledWith("secret", "hashed-password");
  });

  // The version of the row whose hash was checked: the jwt callback copies it
  // into the new session and never reads a later one.
  it("returns the session version of the row whose password it checked", async () => {
    mockFindUnique.mockResolvedValue({
      id: "user-1",
      email: "user@example.com",
      name: "User",
      role: "USER",
      isSuperAdmin: false,
      sessionVersion: 7,
      password: "hashed-password",
      emailVerified: new Date("2026-06-12T00:00:00.000Z"),
    });
    mockCompare.mockResolvedValue(true);

    const provider = captured.providers.find((entry) => entry.id === "credentials");
    const authorize = provider?.options.authorize as
      | ((credentials: Record<string, unknown>) => Promise<unknown>)
      | undefined;

    await expect(
      authorize?.({ email: "user@example.com", password: "secret" })
    ).resolves.toMatchObject({ id: "user-1", sessionVersion: 7 });
  });

  it("normalizes mixed-case credentials emails before lookup", async () => {
    mockFindUnique.mockResolvedValue({
      id: "user-1",
      email: "user@example.com",
      name: "User",
      role: "USER",
      isSuperAdmin: false,
      password: "hashed-password",
      emailVerified: new Date("2026-06-12T00:00:00.000Z"),
    });
    mockCompare.mockResolvedValue(true);

    const provider = captured.providers.find((entry) => entry.id === "credentials");
    const authorize = provider?.options.authorize as
      | ((credentials: Record<string, unknown>) => Promise<unknown>)
      | undefined;

    await authorize?.({ email: " USER@example.COM ", password: "secret" });

    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { email: "user@example.com" },
    });
  });
});

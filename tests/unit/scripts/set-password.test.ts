import bcrypt from "bcryptjs";
import { PassThrough, Readable, Writable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockApplyCredentialChange = vi.hoisted(() => vi.fn());
const mockClearLoginAttempts = vi.hoisted(() => vi.fn());
const logMock = vi.hoisted(() => ({
  auth: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));

const bcryptHash = vi.hoisted(() =>
  vi.fn<(password: string, cost: number) => Promise<string>>()
);

// The script asks for cost 12. One real cost-12 hash takes ~1 s on an idle
// machine, and these tests do two per case, so a loaded suite passes the 5 s
// timeout. The test records the requested cost and hashes at cost 4; compare()
// reads the cost from the hash, so it still checks the real stored value.
vi.mock("bcryptjs", async (importOriginal) => {
  const actual = (await importOriginal<typeof import("bcryptjs")>()).default;
  bcryptHash.mockImplementation((password) => actual.hash(password, 4));
  return { default: { ...actual, hash: bcryptHash } };
});

vi.mock("../../../src/lib/logger", () => ({
  log: logMock,
}));

vi.mock("../../../src/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
    $disconnect: vi.fn(),
  },
}));

// The write and its session-version increment have their own tests
// (credential-change.test.ts); here the script must hand the change to it.
vi.mock("../../../src/lib/auth/credential-change", () => ({
  applyCredentialChange: (...args: unknown[]) => mockApplyCredentialChange(...args),
}));

// The attempt count lives in Redis and has its own tests
// (auth-login-attempts.test.ts); here the script must ask to clear it.
vi.mock("../../../src/lib/auth/login-attempts", () => ({
  clearLoginAttempts: (...args: unknown[]) => mockClearLoginAttempts(...args),
}));

import {
  main,
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_LENGTH,
  USAGE,
  validatePassword,
  type SetPasswordIo,
} from "../../../scripts/set-password";
import * as passwordPolicy from "../../../src/lib/auth/password-policy";

function capture() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return { stream, text: () => chunks.join("") };
}

function pipedIo(input: string) {
  const stdout = capture();
  const stderr = capture();
  const io: SetPasswordIo = {
    stdin: Readable.from([input]),
    stdout: stdout.stream,
    stderr: stderr.stream,
  };
  return { io, stdout, stderr };
}

// A terminal: each time the script switches raw mode on (one prompt), the next
// keystroke chunk arrives.
function ttyIo(keystrokes: string[]) {
  const stdout = capture();
  const stderr = capture();
  const pending = [...keystrokes];
  const stdin = new PassThrough();
  const setRawMode = vi.fn((mode: boolean) => {
    if (mode) {
      const next = pending.shift();
      if (next !== undefined) setImmediate(() => stdin.write(next));
    }
    return stdin;
  });
  const io: SetPasswordIo = {
    stdin: Object.assign(stdin, { isTTY: true, setRawMode }),
    stdout: stdout.stream,
    stderr: stderr.stream,
  };
  return { io, stdout, stderr, setRawMode };
}

type SetPasswordChange = {
  kind: "set_password";
  passwordHash: string;
  markEmailVerified: boolean;
};

function storedChange(): SetPasswordChange {
  expect(mockApplyCredentialChange).toHaveBeenCalledTimes(1);
  const [userId, change] = mockApplyCredentialChange.mock.calls[0] as [
    string,
    SetPasswordChange,
  ];
  expect(userId).toBe("user-1");
  expect(change.kind).toBe("set_password");
  return change;
}

async function storedHash(): Promise<string> {
  return storedChange().passwordHash;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUserFindUnique.mockResolvedValue({
    id: "user-1",
    emailVerified: new Date("2026-01-01T00:00:00Z"),
  });
  mockApplyCredentialChange.mockResolvedValue(undefined);
  mockClearLoginAttempts.mockResolvedValue(true);
});

describe("scripts/set-password", () => {
  it("writes a bcrypt hash of the piped password and exits 0", async () => {
    const { io, stdout } = pipedIo("newpass123\n");

    const code = await main(["--email", " Admin@Example.COM "], io);

    expect(code).toBe(0);
    expect(mockUserFindUnique).toHaveBeenCalledWith({
      where: { email: "admin@example.com" },
      select: { id: true, emailVerified: true },
    });
    const hash = await storedHash();
    expect(bcryptHash).toHaveBeenCalledWith("newpass123", 12);
    expect(hash).not.toBe("newpass123");
    expect(hash).toMatch(/^\$2[aby]\$/);
    expect(await bcrypt.compare("newpass123", hash)).toBe(true);
    expect(stdout.text()).toContain("Password updated for admin@example.com.");
    expect(logMock.auth).toHaveBeenCalledWith("password_set_from_cli", {
      userId: "user-1",
    });
  });

  // Password sign-in refuses a user with no emailVerified, and there is no
  // verification flow any more: an account created before that flow was removed
  // would stay locked out after a reset.
  it("marks a never-verified user as verified, so the new password signs in", async () => {
    mockUserFindUnique.mockResolvedValue({ id: "user-1", emailVerified: null });
    const { io } = pipedIo("newpass123\n");

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(0);
    expect(storedChange().markEmailVerified).toBe(true);
  });

  it("keeps the verification date of a verified user", async () => {
    const { io } = pipedIo("newpass123\n");

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(0);
    expect(storedChange().markEmailVerified).toBe(false);
  });

  // A new password closes the sessions issued before it: the script writes it
  // only through applyCredentialChange, which increments the session version
  // in the same write.
  it("writes the password as one credential change, and logs after the write", async () => {
    const { io } = pipedIo("newpass123\n");

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(0);
    expect(mockApplyCredentialChange).toHaveBeenCalledWith("user-1", {
      kind: "set_password",
      passwordHash: expect.stringMatching(/^\$2[aby]\$/),
      markEmailVerified: false,
    });
    expect(mockApplyCredentialChange.mock.invocationCallOrder[0]).toBeLessThan(
      logMock.auth.mock.invocationCallOrder[0] ?? 0
    );
  });

  it("reports no success when the write fails", async () => {
    const failure = new Error("connection lost");
    mockApplyCredentialChange.mockRejectedValue(failure);
    const { io, stdout } = pipedIo("newpass123\n");

    await expect(main(["--email", "admin@example.com"], io)).rejects.toBe(failure);

    expect(stdout.text()).toBe("");
    expect(logMock.auth).not.toHaveBeenCalled();
  });

  // Ten wrong passwords lock an email for 15 minutes, the right password too.
  // The reset is the owner's way back in: it also clears the email's count.
  it("clears the sign-in attempt count of the normalized email after the write", async () => {
    const { io, stderr } = pipedIo("newpass123\n");

    const code = await main(["--email", " Admin@Example.COM "], io);

    expect(code).toBe(0);
    expect(stderr.text()).toBe("");
    expect(mockClearLoginAttempts).toHaveBeenCalledTimes(1);
    expect(mockClearLoginAttempts).toHaveBeenCalledWith("admin@example.com");
    expect(mockApplyCredentialChange.mock.invocationCallOrder[0]).toBeLessThan(
      mockClearLoginAttempts.mock.invocationCallOrder[0] ?? 0
    );
  });

  it("keeps the count when no password is written", async () => {
    mockApplyCredentialChange.mockRejectedValue(new Error("connection lost"));
    const refused = pipedIo("short\n");
    const failed = pipedIo("newpass123\n");

    expect(await main(["--email", "admin@example.com"], refused.io)).toBe(1);
    await expect(main(["--email", "admin@example.com"], failed.io)).rejects.toThrow(
      "connection lost"
    );

    expect(mockClearLoginAttempts).not.toHaveBeenCalled();
  });

  // The password is already set: a Redis failure must not turn that into a
  // failed reset. The owner still learns that the lock stays until it expires.
  // The limiter fails open: it reports the failure, it does not throw.
  it("exits 0 and warns on stderr when the count cannot be cleared", async () => {
    mockClearLoginAttempts.mockResolvedValue(false);
    const { io, stdout, stderr } = pipedIo("newpass123\n");

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(0);
    expect(storedChange().passwordHash).toMatch(/^\$2[aby]\$/);
    expect(stdout.text()).toContain("Password updated for admin@example.com.");
    expect(stderr.text()).toContain(
      "Could not reset the sign-in attempt limit for admin@example.com: Redis did not answer."
    );
    expect(stderr.text()).toContain("The limit resets on its own within 15 minutes.");
  });

  it("keeps a character whose UTF-8 bytes arrive in two piped chunks", async () => {
    // "é" is two bytes (0xC3 0xA9); the pipe splits it between them.
    const bytes = Buffer.from("secreté12\n", "utf8");
    const { io } = pipedIo("");
    io.stdin = Readable.from([bytes.subarray(0, 7), bytes.subarray(7)]);

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(0);
    expect(bcryptHash).toHaveBeenCalledWith("secreté12", 12);
  });

  it("accepts --email=<email>", async () => {
    const { io } = pipedIo("newpass123\r\n");

    const code = await main(["--email=admin@example.com"], io);

    expect(code).toBe(0);
    expect(await bcrypt.compare("newpass123", await storedHash())).toBe(true);
  });

  it("exits 1 with a message when the user does not exist", async () => {
    mockUserFindUnique.mockResolvedValue(null);
    const { io, stderr } = pipedIo("newpass123\n");

    const code = await main(["--email", "nobody@example.com"], io);

    expect(code).toBe(1);
    expect(stderr.text()).toContain("No user with email nobody@example.com.");
    expect(mockApplyCredentialChange).not.toHaveBeenCalled();
  });

  it("rejects a password under 8 characters", async () => {
    const { io, stderr } = pipedIo("short\n");

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(1);
    expect(stderr.text()).toContain("Password must be at least 8 characters.");
    expect(mockApplyCredentialChange).not.toHaveBeenCalled();
  });

  // bcrypt reads only the first 72 bytes. A longer password would be stored
  // cut, so a reset from "<72 bytes>a" to "<72 bytes>b" would leave the old
  // password working.
  it("rejects a password of 73 bytes, one over bcrypt's limit", async () => {
    const { io, stderr } = pipedIo(`${"x".repeat(72)}b\n`);

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(1);
    expect(stderr.text()).toContain("Password must be at most 72 bytes");
    expect(mockApplyCredentialChange).not.toHaveBeenCalled();
  });

  it("counts bytes, not characters, against the 72-byte limit", async () => {
    // 37 characters, 73 bytes: "é" is two bytes in UTF-8.
    const { io, stderr } = pipedIo(`${"é".repeat(36)}x\n`);

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(1);
    expect(stderr.text()).toContain("Password must be at most 72 bytes");
    expect(mockApplyCredentialChange).not.toHaveBeenCalled();
  });

  // One password rule: the reset accepts exactly what POST /api/auth/register
  // accepts.
  it("validates with the same rule as registration", () => {
    expect(validatePassword).toBe(passwordPolicy.passwordPolicyError);
    expect(MIN_PASSWORD_LENGTH).toBe(passwordPolicy.MIN_PASSWORD_LENGTH);
    expect(MAX_PASSWORD_BYTES).toBe(passwordPolicy.MAX_PASSWORD_BYTES);
  });

  it("accepts a password of exactly 72 bytes", async () => {
    const password = "x".repeat(72);
    const { io } = pipedIo(`${password}\n`);

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(0);
    expect(await bcrypt.compare(password, await storedHash())).toBe(true);
  });

  it("exits 1 with the usage when --email is missing", async () => {
    const { io, stderr } = pipedIo("newpass123\n");

    const code = await main([], io);

    expect(code).toBe(1);
    expect(stderr.text()).toContain(USAGE);
    expect(mockUserFindUnique).not.toHaveBeenCalled();
  });

  it("reads the password twice on a terminal without echoing it", async () => {
    // "\u007f" is backspace: "secrex" + backspace + "t12" = "secret12".
    const { io, stderr, setRawMode } = ttyIo(["secrex\u007ft12\r", "secret12\r"]);

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(0);
    expect(await bcrypt.compare("secret12", await storedHash())).toBe(true);
    expect(stderr.text()).toBe("New password: \nConfirm password: \n");
    expect(setRawMode.mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it("erases a whole emoji on backspace", async () => {
    // "😀" is two UTF-16 code units; backspace must remove both.
    const { io } = ttyIo(["secret😀\u007f12\r", "secret12\r"]);

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(0);
    expect(bcryptHash).toHaveBeenCalledWith("secret12", 12);
  });

  it("exits 1 when the two terminal entries differ", async () => {
    const { io, stderr } = ttyIo(["secret12\r", "secret13\r"]);

    const code = await main(["--email", "admin@example.com"], io);

    expect(code).toBe(1);
    expect(stderr.text()).toContain("Passwords do not match.");
    expect(mockApplyCredentialChange).not.toHaveBeenCalled();
  });
});

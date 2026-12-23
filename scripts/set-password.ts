/**
 * Set a user's password from the command line. A self-hosted instance has no
 * email reset, so this is the forgotten-password path.
 *
 * Usage:
 *   npx tsx scripts/set-password.ts --email <email>
 *   npm run user:set-password -- --email <email>
 *
 * The new password is read from stdin. In a terminal it is asked twice and not
 * echoed; piped input (`printf 'secret\n' | …`) is read as one line.
 * Exit 0 when the password is written, 1 on any refusal.
 */

import "dotenv/config";

import bcrypt from "bcryptjs";
import { StringDecoder } from "string_decoder";
import { pathToFileURL } from "url";

import { applyCredentialChange } from "../src/lib/auth/credential-change";
import { clearLoginAttempts } from "../src/lib/auth/login-attempts";
import { normalizeEmail } from "../src/lib/auth/normalize-email";
import {
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_LENGTH,
  passwordPolicyError as validatePassword,
} from "../src/lib/auth/password-policy";
import { log } from "../src/lib/logger";
import { prisma } from "../src/lib/prisma";
import { closeRedisConnection } from "../src/lib/queue/client";
import { closeRateLimitConnection } from "../src/lib/rate-limit";

// The password rule is the one POST /api/auth/register applies
// (src/lib/auth/password-policy.ts): at least 8 characters, at most bcrypt's
// 72-byte input limit. Past 72 bytes a password would be stored cut, and a
// reset that changes only the bytes after 72 would leave the old password
// working. Same bcrypt cost as the route.
export { MAX_PASSWORD_BYTES, MIN_PASSWORD_LENGTH, validatePassword };
const BCRYPT_COST = 12;

export const USAGE = "Usage: npx tsx scripts/set-password.ts --email <email>";

export interface PasswordInput extends NodeJS.ReadableStream {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

export interface SetPasswordIo {
  stdin: PasswordInput;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export class SetPasswordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetPasswordError";
  }
}

export function parseArgs(
  argv: string[]
): { ok: true; email: string } | { ok: false; error: string } {
  let email: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--email") {
      email = argv[i + 1];
      i++;
    } else if (arg?.startsWith("--email=")) {
      email = arg.slice("--email=".length);
    }
  }

  if (!email || email.startsWith("--") || email.trim() === "") {
    return { ok: false, error: "Missing --email <email>." };
  }
  return { ok: true, email: normalizeEmail(email) };
}

// Piped input: the first line, without its line ending. One decoder for the
// whole stream: a pipe can split a multi-byte character between two chunks.
async function readPipedLine(stdin: PasswordInput): Promise<string> {
  const decoder = new StringDecoder("utf8");
  let data = "";
  for await (const chunk of stdin) {
    data += typeof chunk === "string" ? chunk : decoder.write(chunk);
  }
  data += decoder.end();
  return data.split(/\r?\n/)[0] ?? "";
}

// Terminal input: raw mode, so typed characters are never echoed.
function readHiddenLine(
  stdin: PasswordInput,
  stderr: NodeJS.WritableStream,
  prompt: string
): Promise<string> {
  if (!stdin.setRawMode) {
    throw new SetPasswordError("Cannot hide input on this terminal.");
  }
  const setRawMode = stdin.setRawMode.bind(stdin);

  stderr.write(prompt);
  setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();

  return new Promise((resolve, reject) => {
    let value = "";

    const finish = (outcome: () => void) => {
      stdin.removeListener("data", onData);
      setRawMode(false);
      stdin.pause();
      stderr.write("\n");
      outcome();
    };

    function onData(chunk: string | Buffer) {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const char of text) {
        if (char === "\r" || char === "\n" || char === "\u0004") {
          finish(() => resolve(value));
          return;
        }
        if (char === "\u0003") {
          finish(() => reject(new SetPasswordError("Cancelled.")));
          return;
        }
        if (char === "\u007f" || char === "\b") {
          // One typed character, not one UTF-16 unit: an emoji is two.
          value = Array.from(value).slice(0, -1).join("");
          continue;
        }
        value += char;
      }
    }

    stdin.on("data", onData);
  });
}

export async function readPassword(io: SetPasswordIo): Promise<string> {
  if (!io.stdin.isTTY) {
    return readPipedLine(io.stdin);
  }

  const password = await readHiddenLine(io.stdin, io.stderr, "New password: ");
  const confirmation = await readHiddenLine(
    io.stdin,
    io.stderr,
    "Confirm password: "
  );
  if (password !== confirmation) {
    throw new SetPasswordError("Passwords do not match.");
  }
  return password;
}

export async function main(
  argv: string[],
  io: SetPasswordIo = {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  }
): Promise<number> {
  const args = parseArgs(argv);
  if (!args.ok) {
    io.stderr.write(`${args.error}\n${USAGE}\n`);
    return 1;
  }

  const user = await prisma.user.findUnique({
    where: { email: args.email },
    select: { id: true, emailVerified: true },
  });
  if (!user) {
    io.stderr.write(`No user with email ${args.email}.\n`);
    return 1;
  }

  let password: string;
  try {
    password = await readPassword(io);
  } catch (error) {
    if (error instanceof SetPasswordError) {
      io.stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }

  const invalid = validatePassword(password);
  if (invalid) {
    io.stderr.write(`${invalid}\n`);
    return 1;
  }

  // A new password closes every session issued before it: the change
  // increments the session version in the same write.
  await applyCredentialChange(user.id, {
    kind: "set_password",
    passwordHash: await bcrypt.hash(password, BCRYPT_COST),
    // Password sign-in refuses a user with no emailVerified, and there is no
    // verification flow any more. An older account can have none: without
    // this, the reset would succeed and the sign-in still fail.
    markEmailVerified: !user.emailVerified,
  });
  log.auth("password_set_from_cli", { userId: user.id });
  io.stdout.write(`Password updated for ${args.email}.\n`);

  // Ten wrong passwords lock the email for 15 minutes, the right one too. The
  // reset is the owner's way back in, so it also clears the email's count. The
  // password is already written: a failure here only leaves the lock to expire.
  // The clear fails open (no throw), so its result says whether it worked.
  if (!(await clearLoginAttempts(args.email))) {
    io.stderr.write(
      `Could not reset the sign-in attempt limit for ${args.email}: Redis did not answer. The limit resets on its own within 15 minutes.\n`
    );
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      log.error("[SetPassword] Failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    })
    // An open connection keeps the process running after its work is done. The
    // Redis closes are bounded: with Redis down, a plain quit() can wait forever.
    .finally(async () => {
      await Promise.all([
        prisma.$disconnect(),
        closeRateLimitConnection(2_000),
        closeRedisConnection(2_000),
      ]);
    });
}

// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Regression guard. A changed credential must close the user's older sessions,
// so every write of `User.password` on an existing user and every delete of an
// `Account` goes through applyCredentialChange(), which increments
// `User.sessionVersion` in the same write. A write anywhere else would change
// the credential and leave the old sessions open.
//
// Allowed elsewhere, because the rules do not match them: `user.create` with a
// password (a new user has no session yet) and `account.update` (token refresh).
// An `accounts: { delete… }` nested in a user write counts as an account delete.

const ROOT = resolve(__dirname, "../..");
const SCANNED_DIRS = ["src", "scripts"];
const SKIPPED_DIRS = new Set([join(ROOT, "src", "generated")]);
const CREDENTIAL_CHANGE = "src/lib/auth/credential-change.ts";

type Rule = "account_delete" | "user_password_write" | "raw_users_password";

interface Hit {
  rule: Rule;
  line: number;
}

const ACCOUNT_DELETE = /\.account\s*\.\s*(?:delete|deleteMany)\s*\(/g;
const USER_WRITE = /\.user\s*\.\s*(?:update|updateMany|updateManyAndReturn|upsert)\s*(?=\()/g;
// `accounts: { delete… }` inside a user write deletes the user's accounts too.
const NESTED_ACCOUNTS = /\baccounts\s*:\s*(?=\{)/g;
const RAW_SQL = /\$(?:executeRaw|queryRaw)(?:Unsafe)?\b/g;

// Index just past the string literal that opens at `start`. A template's
// `${…}` parts are skipped as code.
function skipQuoted(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const char = source[i];
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char === quote) return i + 1;
    if (quote === "`" && char === "$" && source[i + 1] === "{") {
      i = skipBalanced(source, i + 1);
      continue;
    }
    i++;
  }
  return i;
}

// Index just past the bracket that closes the one at `start`. A bracket inside
// a string or a comment does not count.
function skipBalanced(source: string, start: number): number {
  const open = source[start];
  const close = open === "(" ? ")" : open === "{" ? "}" : ">";
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const char = source[i];
    if (char === "'" || char === '"' || char === "`") {
      i = skipQuoted(source, i);
      continue;
    }
    if (char === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (char === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (char === open) depth++;
    if (char === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return i;
}

function skipSpaces(source: string, start: number): number {
  let i = start;
  while (i < source.length && /\s/.test(source[i] ?? "")) i++;
  return i;
}

// The text of a raw query: its tagged template or its argument list, after an
// optional type argument. A bare reference (no call) has no text.
function rawQueryText(source: string, afterName: number): string {
  let i = skipSpaces(source, afterName);
  if (source[i] === "<") i = skipSpaces(source, skipBalanced(source, i));
  if (source[i] === "`") return source.slice(i, skipQuoted(source, i));
  if (source[i] === "(") return source.slice(i, skipBalanced(source, i));
  return "";
}

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function deletesNestedAccounts(args: string): boolean {
  for (const match of args.matchAll(NESTED_ACCOUNTS)) {
    const open = match.index + match[0].length;
    if (/\bdelete(?:Many)?\s*:/.test(args.slice(open, skipBalanced(args, open)))) return true;
  }
  return false;
}

function findCredentialWrites(source: string): Hit[] {
  const hits: Hit[] = [];

  for (const match of source.matchAll(ACCOUNT_DELETE)) {
    hits.push({ rule: "account_delete", line: lineAt(source, match.index) });
  }

  for (const match of source.matchAll(USER_WRITE)) {
    const open = match.index + match[0].length;
    const args = source.slice(open, skipBalanced(source, open));
    if (/password/i.test(args)) {
      hits.push({ rule: "user_password_write", line: lineAt(source, match.index) });
    }
    if (deletesNestedAccounts(args)) {
      hits.push({ rule: "account_delete", line: lineAt(source, match.index) });
    }
  }

  for (const match of source.matchAll(RAW_SQL)) {
    const text = rawQueryText(source, match.index + match[0].length);
    if (/users/i.test(text) && /password/i.test(text)) {
      hits.push({ rule: "raw_users_password", line: lineAt(source, match.index) });
    }
  }

  return hits.sort((a, b) => a.line - b.line);
}

function collectFiles(dir: string): string[] {
  if (SKIPPED_DIRS.has(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(full));
    } else if (/\.tsx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function repoPath(file: string): string {
  return relative(ROOT, file).split("\\").join("/");
}

describe("no credential write outside applyCredentialChange", () => {
  it("finds no password write or account delete in src/ and scripts/", () => {
    const offenders = SCANNED_DIRS.flatMap((dir) => collectFiles(join(ROOT, dir)))
      .filter((file) => repoPath(file) !== CREDENTIAL_CHANGE)
      .flatMap((file) =>
        findCredentialWrites(readFileSync(file, "utf8")).map(
          (hit) => `${repoPath(file)}:${hit.line} ${hit.rule}`
        )
      );

    expect(
      offenders,
      `Write the credential through applyCredentialChange() (${CREDENTIAL_CHANGE}):\n${offenders.join("\n")}`
    ).toEqual([]);
  });

  // Positive control: the one allowed home of these writes must match, or a
  // broken pattern would pass the scan above on any code.
  it("matches the writes inside the credential-change module", () => {
    const file = join(ROOT, CREDENTIAL_CHANGE);
    expect(existsSync(file)).toBe(true);
    const rules = new Set(
      findCredentialWrites(readFileSync(file, "utf8")).map((hit) => hit.rule)
    );
    expect(rules).toContain("account_delete");
    expect(rules).toContain("user_password_write");
  });

  describe("the patterns", () => {
    const rulesIn = (source: string) =>
      findCredentialWrites(source).map((hit) => hit.rule);

    it("matches an account delete on any client, also split over lines", () => {
      expect(rulesIn("await tx.account.delete({ where: { id } });")).toEqual([
        "account_delete",
      ]);
      expect(rulesIn("await prisma.account\n  .deleteMany({ where: { userId } });")).toEqual([
        "account_delete",
      ]);
    });

    it("matches a user update, updateMany or upsert that names a password", () => {
      expect(
        rulesIn(
          "await prisma.user.update({\n  where: { id },\n  data: { password: hash },\n});"
        )
      ).toEqual(["user_password_write"]);
      expect(rulesIn("await tx.user.updateMany({ data: { password: null } });")).toEqual([
        "user_password_write",
      ]);
      expect(
        rulesIn("await prisma.user.upsert({ where, create: {}, update: { password } });")
      ).toEqual(["user_password_write"]);
      expect(
        rulesIn("await tx.user.updateManyAndReturn({ data: { password: null } });")
      ).toEqual(["user_password_write"]);
    });

    it("matches an account delete nested in a user write", () => {
      expect(
        rulesIn(
          "await prisma.user.update({\n  where: { id },\n  data: { accounts: { deleteMany: { provider } } },\n});"
        )
      ).toEqual(["account_delete"]);
      expect(
        rulesIn("await tx.user.upsert({ where, create: {}, update: { accounts: { delete: { id } } } });")
      ).toEqual(["account_delete"]);
      expect(
        rulesIn("await tx.user.update({ where, data: { accounts: { create: { provider }, deleteMany: {} } } });")
      ).toEqual(["account_delete"]);
    });

    it("reads a user update only up to its closing parenthesis", () => {
      expect(
        rulesIn(
          'await prisma.user.update({ where: { id }, data: { name: ")" } });\nconst password = "x";'
        )
      ).toEqual([]);
    });

    it("matches raw SQL that names users and password", () => {
      expect(
        rulesIn('await tx.$executeRaw`UPDATE "users" SET "password" = NULL WHERE id = ${id}`;')
      ).toEqual(["raw_users_password"]);
      expect(
        rulesIn('await prisma.$executeRawUnsafe(\'UPDATE users SET password = $1\', hash);')
      ).toEqual(["raw_users_password"]);
      expect(
        rulesIn('await tx.$queryRaw<{ id: string }[]>`UPDATE "users" SET "password" = NULL RETURNING id`;')
      ).toEqual(["raw_users_password"]);
    });

    it("leaves other writes alone", () => {
      expect(rulesIn("await prisma.user.create({ data: { email, password } });")).toEqual([]);
      expect(rulesIn("await tx.account.update({ where: { id }, data: { access_token } });")).toEqual([]);
      expect(
        rulesIn('await prisma.user.update({ where: { id }, data: { anthropicApiKeyStatus: "invalid" } });')
      ).toEqual([]);
      expect(rulesIn("await prisma.$queryRaw`SELECT 1`;")).toEqual([]);
      expect(rulesIn('await tx.$queryRaw`SELECT password FROM "accounts"`;')).toEqual([]);
    });
  });
});

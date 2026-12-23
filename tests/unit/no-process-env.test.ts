import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const SRC = resolve(__dirname, "../../src");

// Regression guard. These vars are read exclusively through
// validateEnv() — a direct `process.env.<VAR>` read anywhere in src/ would
// reintroduce the unvalidated-config class.
//
// NOTE: vars still read directly by design (declared in env.ts, but accessed via
// process.env to avoid coupling widely-mocked / env-dynamic modules to a cached
// validateEnv() — DATABASE_URL, REDIS_URL, LOG_*, QUEUE_SIGNING_*, AUTH_SECRET,
// *_ENCRYPTION_KEY, AUDIT_USE_CLI, ANTHROPIC_API_KEY, AUDIT_SDK_CONCURRENCY,
// TRUSTED_PROXY_COUNT, GITHUB_APP_CLIENT_*) are intentionally NOT guarded
// here.
const FULLY_ROUTED_VARS = [
  "RIPGREP_PATH",
  "CLONE_BASE_DIR",
  "NEXT_PUBLIC_APP_URL",
  "CLAUDE_CLI_PATH",
  "CLAUDE_CLI_MODEL",
  "CLAUDE_CLI_MAX_TURNS",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CODEX_CLI_PATH",
  "CODEX_CLI_MODEL",
  "CODEX_CLI_REASONING_EFFORT",
  "AUDIT_CLI_ENV_PASSTHROUGH",
];

// The only files still allowed a direct read of a fully-routed var, each with
// its reason. Keep this to seams that cannot call validateEnv().
const DIRECT_READ_EXCEPTIONS: Partial<Record<string, string[]>> = {
  // Names the Auth.js cookies at module scope from the instance URL (AUTH_URL,
  // else NEXT_PUBLIC_APP_URL); validateEnv() at module scope breaks test
  // isolation (see the note in src/lib/env.ts).
  // The proxy compares a request's Origin with the same URL on every request,
  // through runtimeInstanceOrigin() in lib/instance-origin.ts. That helper
  // reads the env through a parameter, not a literal read, which Next.js
  // inlines at build time, so this grep does not list it.
  NEXT_PUBLIC_APP_URL: ["lib/auth.config.ts"],
};

function grepVarLines(name: string): string[] {
  try {
    const out = execFileSync(
      "grep",
      ["-rn", "--include=*.ts", "--include=*.tsx", `process.env.${name}`, SRC],
      { encoding: "utf8" }
    );
    return out
      .split("\n")
      .filter(Boolean)
      .filter((l) => !l.includes("/generated/"))
      .filter((l) => !l.includes("/lib/env.ts"));
  } catch (error) {
    // grep exits 1 when nothing matches; any other failure must surface.
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

// grep -rn prints `<absolute path>:<line>:<text>`.
function isLineIn(line: string, file: string): boolean {
  return line.startsWith(`${resolve(SRC, file)}:`);
}

describe("no direct process.env reads for fully-routed vars", () => {
  for (const name of FULLY_ROUTED_VARS) {
    it(`reads ${name} only through validateEnv()`, () => {
      const exceptions = DIRECT_READ_EXCEPTIONS[name] ?? [];
      expect(
        grepVarLines(name).filter(
          (line) => !exceptions.some((file) => isLineIn(line, file))
        )
      ).toEqual([]);
    });
  }

  // An exception the code no longer needs is a hole in the guard: drop it.
  for (const [name, files] of Object.entries(DIRECT_READ_EXCEPTIONS)) {
    for (const file of files ?? []) {
      it(`still needs the ${name} exception for ${file}`, () => {
        expect(grepVarLines(name).some((line) => isLineIn(line, file))).toBe(
          true
        );
      });
    }
  }
});

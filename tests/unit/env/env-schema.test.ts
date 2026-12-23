import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { validateEnv } from "@/lib/env";

// The previously-unschematized vars are now validated + defaulted
// by envSchema. validateEnv() does not cache under NODE_ENV=test, so each call
// re-reads process.env.
describe("envSchema — added vars", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...original };
  });

  afterAll(() => {
    process.env = original;
  });

  it("fails fast when a required var (DATABASE_URL) is missing", () => {
    delete process.env.DATABASE_URL;
    expect(() => validateEnv()).toThrow(/Environment validation failed/);
  });

  it("defaults RIPGREP_PATH to 'rg'", () => {
    delete process.env.RIPGREP_PATH;
    expect(validateEnv().RIPGREP_PATH).toBe("rg");
  });

  it("coerces and defaults AUDIT_SDK_CONCURRENCY to 8", () => {
    delete process.env.AUDIT_SDK_CONCURRENCY;
    expect(validateEnv().AUDIT_SDK_CONCURRENCY).toBe(8);

    process.env.AUDIT_SDK_CONCURRENCY = "4";
    expect(validateEnv().AUDIT_SDK_CONCURRENCY).toBe(4);
  });

  it("leaves optional CLI vars undefined when unset", () => {
    delete process.env.CLAUDE_CLI_MODEL;
    delete process.env.CODEX_CLI_PATH;
    const env = validateEnv();
    expect(env.CLAUDE_CLI_MODEL).toBeUndefined();
    expect(env.CODEX_CLI_PATH).toBeUndefined();
  });

  it("routes the added vars through the validated config when set", () => {
    process.env.CLAUDE_CLI_MODEL = "opus";
    process.env.CODEX_CLI_PATH = "/custom/codex";
    process.env.AUDIT_USE_CLI = "true";
    process.env.CODEX_HOME = "/custom/codex-home";
    const env = validateEnv();
    expect(env.CLAUDE_CLI_MODEL).toBe("opus");
    expect(env.CODEX_CLI_PATH).toBe("/custom/codex");
    expect(env.AUDIT_USE_CLI).toBe("true");
    expect(env.CODEX_HOME).toBe("/custom/codex-home");
  });

  it("defaults AUDIT_CLI_ENV_PASSTHROUGH to an empty list and splits a set value on commas", () => {
    delete process.env.AUDIT_CLI_ENV_PASSTHROUGH;
    expect(validateEnv().AUDIT_CLI_ENV_PASSTHROUGH).toEqual([]);

    process.env.AUDIT_CLI_ENV_PASSTHROUGH = "AWS_PROFILE, ANTHROPIC_VERTEX_PROJECT_ID";
    expect(validateEnv().AUDIT_CLI_ENV_PASSTHROUGH).toEqual([
      "AWS_PROFILE",
      "ANTHROPIC_VERTEX_PROJECT_ID",
    ]);
  });

  it("fails fast when AUDIT_CLI_ENV_PASSTHROUGH names DATABASE_URL", () => {
    process.env.AUDIT_CLI_ENV_PASSTHROUGH = "DATABASE_URL";
    expect(() => validateEnv()).toThrow(/AUDIT_CLI_ENV_PASSTHROUGH: .*DATABASE_URL/);
  });

  it("coerces and defaults RATE_LIMIT_CLONE_PER_MIN to 5", () => {
    delete process.env.RATE_LIMIT_CLONE_PER_MIN;
    expect(validateEnv().RATE_LIMIT_CLONE_PER_MIN).toBe(5);

    process.env.RATE_LIMIT_CLONE_PER_MIN = "3";
    expect(validateEnv().RATE_LIMIT_CLONE_PER_MIN).toBe(3);
  });

  it("documents RATE_LIMIT_CLONE_PER_MIN in .env.example", () => {
    const envExample = readFileSync(join(process.cwd(), ".env.example"), "utf8");
    expect(envExample.includes("RATE_LIMIT_CLONE_PER_MIN="), "RATE_LIMIT_CLONE_PER_MIN").toBe(true);
  });

  it("documents CODEX_HOME and AUDIT_CLI_ENV_PASSTHROUGH in .env.example", () => {
    const envExample = readFileSync(join(process.cwd(), ".env.example"), "utf8");
    // Booleans, so a failure does not print the whole template.
    expect(envExample.includes("CODEX_HOME="), "CODEX_HOME").toBe(true);
    expect(envExample.includes("AUDIT_CLI_ENV_PASSTHROUGH="), "AUDIT_CLI_ENV_PASSTHROUGH").toBe(true);
  });
});

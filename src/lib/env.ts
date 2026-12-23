import { z } from "zod";

import { DEFAULT_APP_URL } from "@/lib/instance-origin";

export const GITHUB_APP_ENV_KEYS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY_BASE64",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_APP_WEBHOOK_SECRET",
  "GITHUB_APP_SLUG",
] as const;

export type GithubAppEnvKey = (typeof GITHUB_APP_ENV_KEYS)[number];

const DEV_QUEUE_SIGNING_SECRET =
  "dev-queue-signing-secret-change-before-production";

// The AUTH_SECRET value .env.example ships. A test pins the file to it.
export const EXAMPLE_AUTH_SECRET = "replace-me-with-openssl-rand-base64-32-output";

// Values older .env.example files shipped. They are public in the git history,
// and an env file copied from an old release can still hold one.
const RETIRED_EXAMPLE_AUTH_SECRETS = ["generate-with-openssl-rand-base64-32"];

const EXAMPLE_AUTH_SECRETS: readonly string[] = [
  EXAMPLE_AUTH_SECRET,
  ...RETIRED_EXAMPLE_AUTH_SECRETS,
];

const MIN_PRODUCTION_AUTH_SECRET_LENGTH = 32;

const booleanFromEnv = (defaultValue: boolean) =>
  z
    .union([
      z.boolean(),
      z.string().transform((value, ctx) => {
        const normalized = value.trim().toLowerCase();
        if (["true", "1", "yes", "on"].includes(normalized)) return true;
        if (["false", "0", "no", "off", ""].includes(normalized)) return false;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Expected boolean-like value (true|false|1|0|yes|no), received "${value}"`,
        });
        return z.NEVER;
      }),
    ])
    .default(defaultValue);

const optionalHexKey = (name: string) =>
  z.preprocess(
    (value) =>
      typeof value === "string" && value.trim() === "" ? undefined : value,
    z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, `${name} must be 64 hex chars (32 bytes)`)
      .optional()
  );

const optionalUrl = (name: string) =>
  z.preprocess(
    (value) =>
      typeof value === "string" && value.trim() === "" ? undefined : value,
    z.string().url(`${name} must be a valid URL`).optional()
  );

const envShape = {
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  AUTH_SECRET: z.string().min(1, "AUTH_SECRET is required"),
  AUTH_URL: optionalUrl("AUTH_URL"),

  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  NEXT_PUBLIC_APP_URL: z.string().default(DEFAULT_APP_URL),
  LOG_LEVEL: z.string().optional(),
  // AGPL-3.0 §13: the "Source" link on every signed-in page. Unset, it points
  // at the upstream repo (src/lib/source-url.ts). Set it when you run a
  // modified version, so users get the source of the code they use.
  SOURCE_CODE_URL: optionalUrl("SOURCE_CODE_URL"),

  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY_BASE64: z.string().optional(),
  GITHUB_APP_CLIENT_ID: z.string().optional(),
  GITHUB_APP_CLIENT_SECRET: z.string().optional(),
  GITHUB_APP_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_APP_SLUG: z.string().optional(),

  ANTHROPIC_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  AUDIT_MODEL: z.string().default("claude-sonnet-4-6"),
  AUDIT_QUALITY_MODEL: z.string().default("claude-sonnet-4-6"),

  // Unset or blank: a new project has no 30-day cap. On a self-host the
  // operator pays for the instance key, so a cap is their opt-in.
  DEFAULT_PROJECT_CAP_USD: z.preprocess(
    (value) =>
      typeof value === "string" && value.trim() === "" ? undefined : value,
    z.coerce.number().min(0).optional()
  ),
  AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: z.coerce.number().min(0).default(0.5),
  AUDIT_RECONCILE_MATCH_BUDGET_USD: z.coerce.number().min(0).default(0.25),
  // Runtime cap on reconcile rescan/re-verification spend. Anchored to the
  // reviewer budget (same "few fat calls" profile), not the tighter match budget.
  // `0` disables the cap (skip the per-batch claim, run every batch).
  AUDIT_RECONCILE_RESCAN_BUDGET_USD: z.coerce.number().min(0).default(0.5),
  // Calls per run for each quality phase, on every engine. The USD budgets
  // above bound only the instance key; these bound a CLI or BYOK run too.
  AUDIT_REFINEMENT_REVIEWER_MAX_CALLS: z.coerce.number().int().positive().default(50),
  AUDIT_RECONCILE_RESCAN_MAX_CALLS: z.coerce.number().int().positive().default(50),
  AUDIT_RECONCILE_MATCH_MAX_CALLS: z.coerce.number().int().positive().default(100),
  AUDIT_AUTO_START_ENABLED: booleanFromEnv(true),
  AUDIT_DOMAIN_MATCH_ENABLED: booleanFromEnv(true),
  // On by default: filesystem repos are the main flow of a self-hosted
  // install. FS_PROJECT_ROOT is the opt-in that matters; the path guard
  // refuses every path while it is blank.
  ALLOW_FILESYSTEM_PROJECTS: booleanFromEnv(true),
  // The first account becomes the instance admin and registration
  // closes. `true` keeps it open after that (new accounts get role USER).
  ALLOW_SIGNUP: booleanFromEnv(false),

  REDIS_URL: z.string().optional(),
  REDIS_PASSWORD: z.string().optional(),
  QUEUE_SIGNING_SECRET: z
    .string()
    .min(32, "QUEUE_SIGNING_SECRET must be at least 32 characters")
    .default(DEV_QUEUE_SIGNING_SECRET),
  QUEUE_SIGNING_ENFORCE: booleanFromEnv(true),

  GITHUB_TOKEN_ENCRYPTION_KEY: optionalHexKey("GITHUB_TOKEN_ENCRYPTION_KEY"),
  ANTHROPIC_KEY_ENCRYPTION_KEY: optionalHexKey("ANTHROPIC_KEY_ENCRYPTION_KEY"),
  CLONE_BASE_DIR: z.string().optional(),
  FS_PROJECT_ROOT: z.string().optional(),
  TRUSTED_PROXY_COUNT: z.coerce.number().int().positive().default(1),

  // Audit tool / engine runtime config.
  RIPGREP_PATH: z.string().default("rg"),
  AUDIT_SDK_CONCURRENCY: z.coerce.number().int().positive().default(8),
  AUDIT_SDK_MAX_TURNS: z.coerce.number().int().positive().optional(),
  // Bounded concurrency for the 16 prompt-gen LLM calls on the
  // API/SDK engines (CLI engines stay strictly serial — one subscription session).
  PROMPT_GEN_CONCURRENCY: z.coerce.number().int().positive().default(3),
  // Tri-state: "true" forces CLI, "false" forces SDK, unset = auto-detect.
  AUDIT_USE_CLI: z.string().optional(),

  // CLI engine binaries / models. Optional — sensible fallbacks at each call
  // site keep local CLI audits working without explicit config.
  CLAUDE_CLI_PATH: z.string().optional(),
  CLAUDE_CLI_MODEL: z.string().optional(),
  CLAUDE_CLI_MAX_TURNS: z.coerce.number().int().positive().optional(),
  CLAUDE_CONFIG_DIR: z.string().optional(),
  CODEX_CLI_PATH: z.string().optional(),
  CODEX_CLI_MODEL: z.string().optional(),
  CODEX_CLI_REASONING_EFFORT: z.string().optional(),
  // The Codex CLI home folder (login + config). Unset or empty: the CLI's
  // own ~/.codex.
  CODEX_HOME: z.string().optional(),
  // More variable names the audit CLIs get from the worker env, on top of
  // the allowlist in src/lib/audit/cli-process.ts. Comma-separated; a name
  // declared in this shape is refused below.
  AUDIT_CLI_ENV_PASSTHROUGH: z
    .string()
    .optional()
    .transform((value) =>
      (value ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
    ),

  // Read directly in src/lib/logger.ts and src/lib/queue/client.ts /
  // src/lib/prisma.ts (widely-imported, widely-mocked modules — calling
  // validateEnv() at their module scope would break test isolation). Declared
  // here so the values are documented + validated, mirroring the
  // CIRCUIT_BREAKER_* precedent below.
  LOG_TO_FILE: z.string().optional(),
  // Read directly by src/lib/prisma.ts, with the same truthy values.
  LOG_SQL_QUERIES: booleanFromEnv(false),

  SENTRY_DSN: z.string().optional(),
  NEXT_PUBLIC_SENTRY_DSN: z.string().optional(),

  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default("VibeAudit <notifications@example.com>"),

  AUDIT_GRAPH_INDEXING_ENABLED: booleanFromEnv(false),
  AUDIT_GRAPH_MAX_REPO_MB: z.coerce.number().int().positive().default(500),
  AUDIT_GRAPH_COCHANGE_WINDOW_DAYS: z.coerce.number().int().positive().default(180),
  AUDIT_GRAPH_COCHANGE_MAX_PAIRS: z.coerce.number().int().positive().default(5000),
  AUDIT_GRAPH_CONCURRENT_INDEX: z.coerce.number().int().positive().default(1),

  RATE_LIMIT_CREDENTIAL_PER_MIN: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: z.coerce.number().int().positive().default(10),
  // Manual finding re-check (POST /api/runs/[id]/rescan). Cheaper
  // than a full audit but still LLM-billed, so it gets its own (tighter) budget.
  RATE_LIMIT_RECHECK_PER_MIN: z.coerce.number().int().positive().default(5),
  // Manual repo clone (POST /api/projects/[id]/clone), per user.
  RATE_LIMIT_CLONE_PER_MIN: z.coerce.number().int().positive().default(5),
  AUDIT_ONE_LOCK_TTL_MS: z.coerce.number().int().positive().default(900_000),

  // Compiled-check audits. Every env var for them lives here.
  // OPENGREP_BIN overrides the binary path; unset, the wrapper tries
  // /usr/local/bin/opengrep (worker image), then the dev install from
  // scripts/checklist/install-opengrep.sh. Any binary must match the pinned
  // version + sha256 (src/lib/checklist/opengrep/version.ts).
  OPENGREP_BIN: z.preprocess(
    (value) =>
      typeof value === "string" && value.trim() === "" ? undefined : value,
    z.string().optional()
  ),
  // Soft pre-flight cap on LLM spend for one checklist compilation.
  CHECKLIST_COMPILE_BUDGET_USD: z.coerce.number().min(0).default(2),
  // Soft pre-flight cap on LLM spend for the judged checks of one run.
  CHECKLIST_JUDGE_BUDGET_USD: z.coerce.number().min(0).default(0.5),
  // Harness only (`--no-judge-cache`): skip the durable judged-answer cache.
  CHECKLIST_JUDGE_CACHE_DISABLED: booleanFromEnv(false),

  // Anthropic API circuit breaker (per-process, in-memory — see
  // src/lib/audit/circuit-breaker.ts). Read directly there with the same
  // defaults; declared here so the values are documented + validated.
  CIRCUIT_BREAKER_FAILURE_THRESHOLD: z.coerce
    .number()
    .int()
    .positive()
    .default(5),
  CIRCUIT_BREAKER_COOLDOWN_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60_000),
};

// Secrets that reach the web and worker env with no envShape entry: the prod
// compose loads .env.production whole, and scripts/init-env.sh writes the
// database password there for the db service.
const PASSTHROUGH_REFUSED_UNDECLARED = new Set(["POSTGRES_PASSWORD"]);

const envSchema = z
  .object(envShape)
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === "production" && !env.AUTH_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AUTH_URL"],
        message: "AUTH_URL is required in production",
      });
    }

    if (
      env.NODE_ENV === "production" &&
      env.QUEUE_SIGNING_SECRET === DEV_QUEUE_SIGNING_SECRET
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["QUEUE_SIGNING_SECRET"],
        message: "QUEUE_SIGNING_SECRET is required in production",
      });
    }

    // Enforce mode without a real secret is a fail-open misconfig: the worker
    // would believe it is rejecting unsigned jobs while signing with the public
    // dev placeholder. Make that impossible to boot in production.
    if (
      env.NODE_ENV === "production" &&
      env.QUEUE_SIGNING_ENFORCE &&
      env.QUEUE_SIGNING_SECRET === DEV_QUEUE_SIGNING_SECRET
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["QUEUE_SIGNING_SECRET"],
        message:
          "QUEUE_SIGNING_SECRET must not be the dev placeholder when enforce mode is enabled in production",
      });
    }

    // AUTH_SECRET signs the session JWT, and the token encryption keys come
    // from it. A copied example file must not reach production with it.
    if (env.NODE_ENV === "production" && EXAMPLE_AUTH_SECRETS.includes(env.AUTH_SECRET)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AUTH_SECRET"],
        message:
          "AUTH_SECRET is the placeholder from .env.example. Generate a secret with `openssl rand -base64 32`",
      });
    }

    if (
      env.NODE_ENV === "production" &&
      env.AUTH_SECRET.length < MIN_PRODUCTION_AUTH_SECRET_LENGTH
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AUTH_SECRET"],
        message: `AUTH_SECRET must be at least ${MIN_PRODUCTION_AUTH_SECRET_LENGTH} characters in production`,
      });
    }

    // A blank value parses as off, so this also refuses QUEUE_SIGNING_ENFORCE=.
    if (env.NODE_ENV === "production" && !env.QUEUE_SIGNING_ENFORCE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["QUEUE_SIGNING_ENFORCE"],
        message: "QUEUE_SIGNING_ENFORCE must be true in production",
      });
    }

    if (env.NODE_ENV === "production" && !env.REDIS_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["REDIS_URL"],
        message: "REDIS_URL is required in production",
      });
    }

    // TLS is optional: the self-hosted compose keeps Redis on an internal
    // network with no published port. rediss:// still works (see
    // src/lib/queue/client.ts). The password stays mandatory in production.
    if (env.NODE_ENV === "production" && !env.REDIS_PASSWORD) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["REDIS_PASSWORD"],
        message: "REDIS_PASSWORD is required in production",
      });
    }

    // The CLI runs inside the audited repo: an app setting in its env would
    // hand the worker's database URL or keys to code the repo can steer.
    for (const name of env.AUDIT_CLI_ENV_PASSTHROUGH) {
      if (Object.hasOwn(envShape, name) || PASSTHROUGH_REFUSED_UNDECLARED.has(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["AUDIT_CLI_ENV_PASSTHROUGH"],
          message: `AUDIT_CLI_ENV_PASSTHROUGH must not list ${name}: it is an app setting, and the audit CLIs never get the app's settings`,
        });
      }
    }

    const presentKeys = GITHUB_APP_ENV_KEYS.filter((key) => {
      const value = env[key];
      return typeof value === "string" && value.trim().length > 0;
    });

    if (presentKeys.length === 0) return;

    for (const key of GITHUB_APP_ENV_KEYS) {
      const value = env[key];
      if (!value || value.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} is required when any GITHUB_APP_* variable is set`,
        });
      }
    }

    const decoded = decodeGithubAppPrivateKey(env.GITHUB_APP_PRIVATE_KEY_BASE64);
    if (!decoded.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["GITHUB_APP_PRIVATE_KEY_BASE64"],
        message: decoded.error,
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

let validated: Env | null = null;

function decodeGithubAppPrivateKey(value: string | undefined):
  | { ok: true; pem: string }
  | { ok: false; error: string } {
  if (!value || value.trim().length === 0) {
    return { ok: false, error: "GITHUB_APP_PRIVATE_KEY_BASE64 is required" };
  }

  const normalized = value.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    return {
      ok: false,
      error: "GITHUB_APP_PRIVATE_KEY_BASE64 must be valid base64",
    };
  }

  const pem = Buffer.from(normalized, "base64").toString("utf8");
  if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem)) {
    return {
      ok: false,
      error: "GITHUB_APP_PRIVATE_KEY_BASE64 must decode to a private key PEM",
    };
  }

  return { ok: true, pem };
}

export function validateEnv(): Env {
  // Tests mutate process.env per-case (e.g. setting CLONE_BASE_DIR or
  // ANTHROPIC_API_KEY then asserting behavior). A cached first parse would serve
  // stale values to every routed read, so under NODE_ENV=test we re-validate on
  // each call. Production caches the first successful parse (validation is cheap,
  // but the call sites are hot).
  const useCache = process.env.NODE_ENV !== "test";
  if (useCache && validated) return validated;

  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const errors = result.error.flatten().fieldErrors;
    const errorMsg = Object.entries(errors)
      .map(([key, msgs]) => `  ${key}: ${msgs?.join(", ")}`)
      .join("\n");

    throw new Error(`Environment validation failed:\n${errorMsg}`);
  }

  if (useCache) validated = result.data;
  return result.data;
}

export function isGithubAppEnabled(): boolean {
  const env = validateEnv();
  return GITHUB_APP_ENV_KEYS.every((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim().length > 0;
  });
}

export function getGithubAppPrivateKey(): string {
  const env = validateEnv();
  const decoded = decodeGithubAppPrivateKey(env.GITHUB_APP_PRIVATE_KEY_BASE64);
  if (!decoded.ok) {
    throw new Error(decoded.error);
  }

  return decoded.pem;
}

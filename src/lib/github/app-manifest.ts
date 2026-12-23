import { randomBytes, timingSafeEqual } from "node:crypto";
import { Octokit } from "@octokit/rest";
import { z } from "zod";

import { GITHUB_APP_ENV_KEYS, type GithubAppEnvKey, validateEnv } from "@/lib/env";
import { GITHUB_USER_AGENT } from "@/lib/github/client";
import { log } from "@/lib/logger";

// The GitHub App Manifest flow: GitHub fills the "New GitHub App" form from a
// manifest, creates the App, and hands back a one-time code that converts into
// the App's credentials.
// https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
//
// The credentials are never stored. The result page shows them once as an env
// block; the admin pastes it into the env file and restarts, so the six
// GITHUB_APP_* keys keep coming from env like every other setting.

export const MANIFEST_RESULT_PATH = "/settings/github-app";
// GitHub: all three steps of the flow must finish within one hour.
export const MANIFEST_FLOW_MAX_AGE_SECONDS = 60 * 60;

// GitHub App names are global on github.com and at most 34 characters.
const GITHUB_APP_NAME_MAX_LENGTH = 34;
const GITHUB_REQUEST_TIMEOUT_MS = 15_000;
const MANIFEST_CODE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// Octokit's request log writes "<METHOD> <path> - <status>" to console.error
// on a failure, and the conversion path carries the one-time code, which still
// works after a 5xx. convertManifestCode logs its own lines without the code,
// so Octokit's lines go nowhere. Errors still throw and are handled there.
const SILENT_OCTOKIT_LOG = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export const githubOrgLoginSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/,
    "Not a valid GitHub organization name"
  );

export type GithubAppManifest = {
  name: string;
  url: string;
  description: string;
  hook_attributes: { url: string; active: boolean };
  redirect_url: string;
  callback_urls: string[];
  setup_url: string;
  setup_on_update: boolean;
  request_oauth_on_install: boolean;
  public: boolean;
  default_permissions: Record<string, "read">;
  default_events: string[];
};

export type ManifestFlowFailure =
  | "STATE_MISMATCH"
  | "INVALID_CODE"
  | "CODE_REJECTED"
  | "MISSING_WEBHOOK_SECRET"
  | "INVALID_RESPONSE"
  | "GITHUB_UNAVAILABLE";

export type ManifestFlowOutcome =
  | {
      ok: true;
      app: { name: string; slug: string; htmlUrl: string };
      envBlock: string;
    }
  | { ok: false; reason: ManifestFlowFailure };

// The URL users open: AUTH_URL, else NEXT_PUBLIC_APP_URL (the same order
// auth.config.ts uses to name the session cookies).
export function getInstanceUrl(): string {
  const env = validateEnv();
  return (env.AUTH_URL || env.NEXT_PUBLIC_APP_URL).replace(/\/+$/, "");
}

// Same values as the manual table in SELF-HOSTING.md → "Your own GitHub App".
export function buildGithubAppManifest(
  instanceUrl: string,
  nameSuffix: string = randomBytes(3).toString("hex")
): GithubAppManifest {
  return {
    name: `VibeAudit ${nameSuffix}`.slice(0, GITHUB_APP_NAME_MAX_LENGTH),
    url: instanceUrl,
    description: `Self-hosted VibeAudit at ${instanceUrl}. Read-only access to the repos you audit.`,
    hook_attributes: { url: `${instanceUrl}/api/webhooks/github`, active: true },
    redirect_url: `${instanceUrl}${MANIFEST_RESULT_PATH}`,
    callback_urls: [`${instanceUrl}/api/auth/callback/github`],
    setup_url: `${instanceUrl}/api/integrations/github/callback`,
    setup_on_update: true,
    request_oauth_on_install: false,
    public: false,
    default_permissions: {
      contents: "read",
      metadata: "read",
      email_addresses: "read",
    },
    // GitHub always sends `installation` and `installation_repositories`.
    default_events: [],
  };
}

export function buildManifestActionUrl(state: string, org?: string): string {
  const path = org
    ? `/organizations/${encodeURIComponent(org)}/settings/apps/new`
    : "/settings/apps/new";
  const url = new URL(path, "https://github.com");
  url.searchParams.set("state", state);
  return url.toString();
}

export function createManifestState(): string {
  return randomBytes(32).toString("hex");
}

export function manifestStateMatches(
  received: string | undefined,
  expected: string | undefined
): boolean {
  if (!received || !expected) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const conversionSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  name: z.string().min(1),
  html_url: z.string().url(),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  webhook_secret: z.string().min(1).nullable(),
  pem: z.string().min(1),
});

// One line per key, in the order env.ts lists them, quoted like
// scripts/init-env.sh writes .env.production.
function formatEnvBlock(values: Record<GithubAppEnvKey, string>): string {
  return GITHUB_APP_ENV_KEYS.map((key) => `${key}="${values[key]}"`).join("\n");
}

function errorStatus(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error) {
    const { status } = error as { status: unknown };
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

// The code is the only credential this call needs (no auth header). It works
// once: a second conversion of the same code answers 404.
export async function convertManifestCode(
  code: string,
  { timeoutMs = GITHUB_REQUEST_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<ManifestFlowOutcome> {
  const octokit = new Octokit({
    userAgent: GITHUB_USER_AGENT,
    // Octokit's plugins log through `log`; @octokit/request has its own
    // `request.log` (deprecation warnings carry the URL). Both stay silent.
    log: SILENT_OCTOKIT_LOG,
    request: {
      log: SILENT_OCTOKIT_LOG,
      // @octokit/request 10 hands fetch only a signal; it has no timeout option.
      signal: AbortSignal.timeout(timeoutMs),
    },
  });

  let data: unknown;
  try {
    ({ data } = await octokit.rest.apps.createFromManifest({ code }));
  } catch (error) {
    const status = errorStatus(error);
    if (status === 404 || status === 422) {
      log.warn("[GithubAppManifest] GitHub rejected the manifest code", { status });
      return { ok: false, reason: "CODE_REJECTED" };
    }
    log.error("[GithubAppManifest] Manifest conversion failed", { status });
    return { ok: false, reason: "GITHUB_UNAVAILABLE" };
  }

  const parsed = conversionSchema.safeParse(data);
  if (!parsed.success) {
    log.error("[GithubAppManifest] Unexpected conversion response", {
      fields: parsed.error.issues.map((issue) => issue.path.join(".")),
    });
    return { ok: false, reason: "INVALID_RESPONSE" };
  }

  const app = parsed.data;
  if (!app.webhook_secret) {
    log.warn("[GithubAppManifest] GitHub App created without a webhook secret", {
      appId: app.id,
      slug: app.slug,
    });
    return { ok: false, reason: "MISSING_WEBHOOK_SECRET" };
  }

  log.info("[GithubAppManifest] GitHub App created", {
    appId: app.id,
    slug: app.slug,
  });

  return {
    ok: true,
    app: { name: app.name, slug: app.slug, htmlUrl: app.html_url },
    envBlock: formatEnvBlock({
      GITHUB_APP_ID: String(app.id),
      GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(app.pem, "utf8").toString("base64"),
      GITHUB_APP_CLIENT_ID: app.client_id,
      GITHUB_APP_CLIENT_SECRET: app.client_secret,
      GITHUB_APP_WEBHOOK_SECRET: app.webhook_secret,
      GITHUB_APP_SLUG: app.slug,
    }),
  };
}

// The result page's whole decision. The state check runs first, so a request
// that did not start in this browser never reaches GitHub.
export async function completeManifestFlow(input: {
  code: string | undefined;
  state: string | undefined;
  expectedState: string | undefined;
}): Promise<ManifestFlowOutcome> {
  if (!manifestStateMatches(input.state, input.expectedState)) {
    return { ok: false, reason: "STATE_MISMATCH" };
  }
  if (!input.code || !MANIFEST_CODE_PATTERN.test(input.code)) {
    return { ok: false, reason: "INVALID_CODE" };
  }
  return convertManifestCode(input.code);
}

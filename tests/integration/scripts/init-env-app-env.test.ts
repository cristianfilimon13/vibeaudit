// @vitest-environment node
/**
 * The seam between scripts/init-env.sh (it writes the self-hosted env
 * file) and what reads that file: Compose (interpolation, `env_file`,
 * `environment`), the app's env schema in production, and the Auth.js cookie
 * names. `init-env.test.ts` checks what the script writes; this file checks
 * that what it writes boots the stack and lets a user sign in on plain http.
 * The script runs against a `docker` stub, under a temp dir.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { sessionCookieNames } from "@/lib/auth/cookie-names";

const REPO = resolve(__dirname, "../../..");
const SCRIPT = join(REPO, "scripts/init-env.sh");

type Service = {
  environment?: Record<string, string>;
  command?: string[];
  ports?: string[];
};
const STACK = parseYaml(readFileSync(join(REPO, "docker-compose.prod.services.yml"), "utf8"), {
  merge: true,
}) as { services: Record<string, Service> };

let dir: string;
let envFile: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibeaudit-init-env-app-"));
  envFile = join(dir, "selfhost.conf");
  const stubBin = join(dir, "bin");
  const volumes = join(dir, "volumes");
  execFileSync("mkdir", ["-p", volumes, stubBin, join(dir, "home"), join(dir, "code")]);
  // `docker volume inspect|create NAME`: a volume is a file under `volumes`.
  await writeFile(
    join(stubBin, "docker"),
    [
      "#!/bin/sh",
      'case "$1 $2" in',
      `  "volume inspect") [ -e "${volumes}/$3" ] ;;`,
      `  "volume create") : > "${volumes}/$3" ;;`,
      '  *) echo "docker stub: unexpected $*" >&2; exit 64 ;;',
      "esac",
      "",
    ].join("\n")
  );
  await chmod(join(stubBin, "docker"), 0o755);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Run init-env.sh in the temp dir and return the values of the file it wrote. */
async function initEnv(extraEnv: Record<string, string> = {}): Promise<Record<string, string>> {
  const result = spawnSync("bash", [SCRIPT, join(dir, "code")], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${join(dir, "bin")}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`,
      HOME: join(dir, "home"),
      VIBEAUDIT_ENV_FILE: envFile,
      ...extraEnv,
    },
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  const values: Record<string, string> = {};
  for (const line of (await readFile(envFile, "utf8")).split("\n")) {
    const match = /^([A-Z0-9_]+)="(.*)"$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

/** Compose interpolation of `${X}`, `${X:-default}` and `${X:?message}`. */
function interpolate(value: string, vars: Record<string, string>): string {
  return value.replace(/\$\{([A-Z0-9_]+)(?::([-?])([^}]*))?\}/g, (_, name: string, op?: string, arg?: string) => {
    const set = vars[name];
    if (set !== undefined && set !== "") return set;
    if (op === "?") throw new Error(`compose: ${arg}`);
    return op === "-" ? (arg ?? "") : "";
  });
}

/** The env a container of the stack starts with: the env file, then `environment` on top. */
function containerEnv(service: string, file: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = { ...file };
  for (const [key, value] of Object.entries(STACK.services[service].environment ?? {})) {
    env[key] = interpolate(String(value), file);
  }
  return env;
}

/** The app's env schema, as a container of the stack runs it. */
async function validateAs(env: Record<string, string>) {
  const saved = process.env;
  process.env = { ...env };
  try {
    // Production caches the first parse: load a fresh module each time.
    vi.resetModules();
    const { validateEnv } = await import("@/lib/env");
    return validateEnv();
  } finally {
    process.env = saved;
  }
}

describe("the env file init-env.sh writes, as the self-hosted stack reads it", () => {
  it.each(["web", "worker"])("boots the %s container: the app's env schema passes in production", async (name) => {
    const file = await initEnv();
    const env = containerEnv(name, file);
    expect(env.NODE_ENV).toBe("production");

    const parsed = await validateAs(env);

    expect(parsed.QUEUE_SIGNING_ENFORCE).toBe(true);
    expect(parsed.ALLOW_FILESYSTEM_PROJECTS).toBe(true);
    expect(parsed.FS_PROJECT_ROOT).toBe(join(dir, "code"));
    expect(parsed.AUTH_URL).toBe(file.AUTH_URL);
  });

  it("gives the app the passwords the db and redis services start with", async () => {
    const file = await initEnv();
    const web = containerEnv("web", file);
    const db = containerEnv("db", file);

    const database = new URL(web.DATABASE_URL);
    expect(database.hostname).toBe("db");
    expect(database.port).toBe("5432");
    expect(decodeURIComponent(database.username)).toBe(db.POSTGRES_USER);
    expect(decodeURIComponent(database.password)).toBe(db.POSTGRES_PASSWORD);
    expect(database.pathname).toBe(`/${db.POSTGRES_DB}`);

    const redis = new URL(web.REDIS_URL);
    expect(redis.hostname).toBe("redis");
    // Redis takes its password from REDISCLI_AUTH at start, as a config line on
    // stdin, so its command never carries the value.
    expect((STACK.services.redis.command ?? []).join(" ")).toContain("$$REDISCLI_AUTH");
    expect(containerEnv("redis", file).REDISCLI_AUTH).toBe(decodeURIComponent(redis.password));
    expect(redis.password).not.toBe("");
  });

  it.each([
    ["the default port", {}, "3135"],
    ["VIBEAUDIT_PORT=3200", { VIBEAUDIT_PORT: "3200" }, "3200"],
  ])("with %s, signs in on plain http at the port compose publishes", async (_, extra, port) => {
    const file = await initEnv(extra);
    expect(file.AUTH_URL).toBe(`http://localhost:${port}`);

    // A browser drops a `__Secure-` or `__Host-` cookie that comes over http,
    // and a Secure cookie on http://localhost would not survive every browser.
    const cookies = sessionCookieNames(file.AUTH_URL);
    expect(cookies.secure).toBe(false);
    for (const cookie of [cookies.sessionToken, cookies.csrfToken, cookies.callbackUrl]) {
      expect(cookie).not.toMatch(/^__(Secure|Host)-/);
    }

    const [published] = (STACK.services.web.ports ?? []).map((entry) => interpolate(entry, file));
    const [bind, hostPort] = published.split(":");
    expect(hostPort).toBe(port);
    expect(bind).toBe("127.0.0.1");
    expect(new URL(file.AUTH_URL).port).toBe(hostPort);
  });

  it("stops compose with the script's hint when the file lacks a required key", async () => {
    const withoutPassword = await initEnv();
    delete withoutPassword.POSTGRES_PASSWORD;

    expect(() => containerEnv("db", withoutPassword)).toThrow("run scripts/init-env.sh");
  });
});

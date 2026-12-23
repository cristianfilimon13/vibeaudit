// @vitest-environment node
/**
 * The seams between the packaging artifacts. Each artifact has its own test.
 * These tests read two artifacts together, so a change to one side
 * without the other goes red:
 * - the working-copy paths of the app, the image ENV and
 *   the volumes of the self-hosted stack;
 * - the commands in README.md and
 *   SELF-HOSTING.md, and the services, images, scripts and volumes they name;
 * - the CI jobs, the npm scripts they run and the
 *   env the test-database scripts read.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { promptSeedModeFromArgv } from "@/lib/audit/seed-prompts";
import { validateEnv } from "@/lib/env";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import { getFsWorkingCopyPath, isFsWorkingCopyPath } from "@/lib/repo/fs-working-copy";

const ROOT = process.cwd();
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

// ---------------------------------------------------------------- Dockerfile

type Stage = { name: string; from: string; lines: string[] };

/** The stages of the Dockerfile, with continuation lines joined and comments dropped. */
function dockerStages(): Map<string, Stage> {
  const logical: string[] = [];
  let pending = "";
  for (const raw of read("Dockerfile").split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.endsWith("\\")) {
      pending += `${line.slice(0, -1).trim()} `;
      continue;
    }
    logical.push(pending + line);
    pending = "";
  }
  const stages = new Map<string, Stage>();
  let stage: Stage | undefined;
  for (const line of logical) {
    const from = /^FROM\s+(\S+)\s+AS\s+(\S+)$/i.exec(line);
    if (from) {
      stage = { name: from[2], from: from[1], lines: [] };
      stages.set(stage.name, stage);
      continue;
    }
    stage?.lines.push(line);
  }
  return stages;
}

const STAGES = dockerStages();

/** The stage and its parents, the base first. */
function chain(name: string): Stage[] {
  const stages: Stage[] = [];
  let stage = STAGES.get(name);
  while (stage) {
    stages.unshift(stage);
    stage = STAGES.get(stage.from);
  }
  if (stages.length === 0) throw new Error(`no Dockerfile stage ${name}`);
  return stages;
}

const instructions = (name: string, keyword: string): string[] =>
  chain(name).flatMap((stage) =>
    stage.lines
      .filter((line) => line.startsWith(`${keyword} `))
      .map((line) => line.slice(keyword.length + 1).trim())
  );

/** The ENV the stage's containers start with, inherited from the parent stages. */
function imageEnv(name: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of instructions(name, "ENV")) {
    for (const pair of line.split(/\s+/)) {
      const eq = pair.indexOf("=");
      if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return env;
}

const imageUser = (name: string): string | undefined => instructions(name, "USER").at(-1);
const imageRuns = (name: string): string => instructions(name, "RUN").join("\n");
/** The COPY lines of the stage itself, not of its parents. */
const stageCopies = (name: string): string[] =>
  (STAGES.get(name)?.lines ?? [])
    .filter((line) => line.startsWith("COPY "))
    .map((line) => line.slice(5).trim());

// ------------------------------------------------------------------- Compose

type BindMount = {
  type: string;
  source: string;
  target: string;
  read_only?: boolean;
  bind?: { create_host_path?: boolean };
};
type ComposeService = {
  build?: { target?: string };
  command?: string[];
  image?: string;
  user?: string;
  environment?: Record<string, string>;
  volumes?: Array<string | BindMount>;
  ports?: string[];
};
type ComposeFile = {
  name?: string;
  services: Record<string, ComposeService>;
  volumes?: Record<string, { external?: boolean; name?: string } | null>;
};

// `merge: true` resolves the `<<: *app` key that web and worker share.
const readCompose = (path: string): ComposeFile =>
  parseYaml(read(path), { merge: true }) as ComposeFile;

const STACK = readCompose("docker-compose.prod.services.yml");
const PROD = readCompose("docker-compose.prod.yml");
const DEV = readCompose("docker-compose.yml");
const DEV_OVERRIDE = readCompose("docker-compose.override.yml");

/** `volume:/path` entries → path → named volume. */
function namedMounts(service: ComposeService): Map<string, string> {
  const mounts = new Map<string, string>();
  for (const volume of service.volumes ?? []) {
    if (typeof volume !== "string") continue;
    const [name, target] = volume.split(":");
    mounts.set(target, name);
  }
  return mounts;
}

const bindMounts = (service: ComposeService): BindMount[] =>
  (service.volumes ?? []).filter(
    (volume): volume is BindMount => typeof volume === "object" && volume.type === "bind"
  );

/** `${VAR:-default}` → default; anything else → itself. */
const composeDefault = (value: string): string => /^\$\{[A-Z_]+:-([^}]+)\}$/.exec(value)?.[1] ?? value;

/** The host port of a `[host:]port:container` entry. */
function hostPort(entry: string): { host: string; container: string } {
  const parts = String(entry).split(":");
  return { host: parts.at(-2)!, container: parts.at(-1)! };
}

// ---------------------------------------------------------------------- Docs

/** Every line of the ```bash blocks of a doc, without its trailing comment. */
function bashLines(path: string): string[] {
  const lines: string[] = [];
  let inBlock = false;
  for (const line of read(path).split("\n")) {
    if (line.startsWith("```")) {
      inBlock = line.startsWith("```bash") && !inBlock;
      continue;
    }
    if (inBlock) lines.push(line.replace(/\s+#.*$/, "").trim());
  }
  return lines.filter(Boolean);
}

const DOC_LINES = [...bashLines("README.md"), ...bashLines("SELF-HOSTING.md")];

type InServiceCommand = { line: string; action: string; service: string; argv: string[] };

/** `docker compose -f docker-compose.prod.yml exec|run <flags> <service> <argv…>` lines. */
function inServiceCommands(): InServiceCommand[] {
  const commands: InServiceCommand[] = [];
  for (const line of DOC_LINES) {
    const match = /^docker compose (?:--env-file \S+ )?-f docker-compose\.prod\.yml (exec|run) (.*)$/.exec(
      line
    );
    if (!match) continue;
    const tokens = match[2].split(/\s+/);
    const at = tokens.findIndex((token) => !token.startsWith("-"));
    commands.push({ line, action: match[1], service: tokens[at], argv: tokens.slice(at + 1) });
  }
  return commands;
}

const PACKAGE = JSON.parse(read("package.json")) as {
  scripts: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const hasPackage = (name: string): boolean =>
  name in (PACKAGE.dependencies ?? {}) || name in (PACKAGE.devDependencies ?? {});

/** .dockerignore as Docker reads it: the last matching pattern wins, `!` re-includes. */
function isDockerIgnored(path: string): boolean {
  const patterns = read(".dockerignore")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const toRegex = (pattern: string): RegExp =>
    new RegExp(
      `^${pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "\u0000")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replace(/\u0000/g, ".*")}$`
    );
  // A pattern that matches a directory excludes everything under it.
  const segments = path.split("/");
  const prefixes = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  let ignored = false;
  for (const raw of patterns) {
    const negate = raw.startsWith("!");
    const regex = toRegex((negate ? raw.slice(1) : raw).replace(/^\/+|\/+$/g, ""));
    if (prefixes.some((prefix) => regex.test(prefix))) ignored = !negate;
  }
  return ignored;
}

// ===================================================================== Tests

const RUNTIME_PATHS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "CLONE_BASE_DIR"] as const;
const APP_SERVICES = ["web", "worker"] as const;

describe("the image and the self-hosted stack", () => {
  describe.each(APP_SERVICES)("the %s container", (name) => {
    const service = STACK.services[name];
    const target = service.build?.target ?? "";

    it("builds a Dockerfile stage that runs as the vibeaudit user, uid 1001", () => {
      expect(STAGES.has(target)).toBe(true);
      expect(imageUser(target)).toBe("vibeaudit");
      expect(imageRuns(target)).toMatch(/adduser [^\n]*-u 1001 [^\n]*vibeaudit/);
      // A compose `user:` would run the app as another uid than the one that
      // owns the volume directories.
      expect(service.user).toBeUndefined();
    });

    it.each(RUNTIME_PATHS)(
      "has %s at one path in the image ENV, the compose environment and a named volume",
      (key) => {
        const path = service.environment?.[key] ?? "";
        expect(path).toMatch(/^\/var\/lib\/vibeaudit\/[a-z]+$/);
        expect(imageEnv(target)[key]).toBe(path);

        const volume = namedMounts(service).get(path);
        expect(volume, `no volume mounted at ${path}`).toBeDefined();
        expect(Object.keys(STACK.volumes ?? {})).toContain(volume);

        // An empty named volume takes the owner of the image directory, so the
        // image must create it and give it to the app user.
        const runs = imageRuns(target);
        expect(runs).toMatch(new RegExp(`mkdir -p [^\\n]*${path}(\\s|$)`));
        expect(runs).toMatch(/chown -R vibeaudit:vibeaudit \/var\/lib\/vibeaudit(\s|$)/);
      }
    );

    it("keeps the CLI logins readable by the app user only", () => {
      const runs = imageRuns(target);
      for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const) {
        expect(runs).toMatch(new RegExp(`chmod 0700 [^\\n]*${service.environment?.[key]}(\\s|$)`));
      }
    });

    it("mounts the repo folder read-only, at the path FS_PROJECT_ROOT names, and never creates it", () => {
      const binds = bindMounts(service);
      expect(binds).toHaveLength(1);
      const [bind] = binds;
      expect(bind.source).toBe(service.environment?.FS_PROJECT_ROOT);
      // The same path in the container: a path typed in the UI is valid in both.
      expect(bind.target).toBe(bind.source);
      expect(bind.read_only).toBe(true);
      expect(bind.bind?.create_host_path).toBe(false);
    });
  });

  describe("filesystem projects, on by default in the stack", () => {
    const saved = process.env.ALLOW_FILESYSTEM_PROJECTS;
    afterEach(() => {
      if (saved === undefined) delete process.env.ALLOW_FILESYSTEM_PROJECTS;
      else process.env.ALLOW_FILESYSTEM_PROJECTS = saved;
    });

    it.each(APP_SERVICES)("the %s container gets a value the app reads as on", (name) => {
      const value = STACK.services[name].environment?.ALLOW_FILESYSTEM_PROJECTS ?? "";
      expect(value).toMatch(/^\$\{ALLOW_FILESYSTEM_PROJECTS:-[^}]+\}$/);
      process.env.ALLOW_FILESYSTEM_PROJECTS = composeDefault(value);
      expect(validateEnv().ALLOW_FILESYSTEM_PROJECTS).toBe(true);
    });

    // Filesystem repos are the main flow of a self-hosted install, in Docker and
    // in `npm run dev` alike. FS_PROJECT_ROOT is the opt-in that matters: the
    // path guard refuses every path while it is blank.
    it("matches the app's own default, which is on, and init-env.sh writes it on", () => {
      delete process.env.ALLOW_FILESYSTEM_PROJECTS;
      expect(validateEnv().ALLOW_FILESYSTEM_PROJECTS).toBe(true);
      expect(read("scripts/init-env.sh")).toContain('set_key "$draft" ALLOW_FILESYSTEM_PROJECTS "true"');
    });
  });

  describe("the prompt seed of the migrate service", () => {
    /** The argv the seed script gets from a `prisma db seed [-- args]` command. */
    const seedArgv = (command: string): string[] => {
      const segment = command.split("&&").find((part) => part.includes("prisma db seed"));
      expect(segment, `no prisma db seed in: ${command}`).toBeDefined();
      const after = segment!.split("prisma db seed")[1].trim().split(/\s+/).filter(Boolean);
      const args = after[0] === "--" ? after.slice(1) : after;
      // prisma.config.ts runs `npx tsx prisma/seed.ts` and appends the args after `--`.
      return [process.execPath, "prisma/seed.ts", ...args];
    };

    it("keeps the admin's prompt edits on every start of the stack", () => {
      const command = STACK.services.migrate.command ?? [];
      expect(command.slice(0, 2)).toEqual(["sh", "-c"]);
      expect(promptSeedModeFromArgv(seedArgv(command[2]))).toBe("keep-existing");
      // The seed script takes its mode from that argv.
      expect(read("prisma/seed.ts")).toContain("promptSeedModeFromArgv(process.argv)");
    });

    it("refreshes the shipped prompts only with the manual command SELF-HOSTING.md gives for it", () => {
      const manual = inServiceCommands().find((command) => command.service === "migrate");
      expect(promptSeedModeFromArgv(seedArgv(manual?.argv.join(" ") ?? ""))).toBe("refresh");
    });
  });

  it("gives web and worker the same runtime paths and the same mounts", () => {
    const [web, worker] = APP_SERVICES.map((name) => STACK.services[name]);
    for (const key of [...RUNTIME_PATHS, "FS_PROJECT_ROOT", "ALLOW_FILESYSTEM_PROJECTS"]) {
      expect(worker.environment?.[key]).toBe(web.environment?.[key]);
    }
    expect(worker.volumes).toEqual(web.volumes);
  });

  describe("the working copy under the stack's CLONE_BASE_DIR", () => {
    const cloneBaseDir = STACK.services.worker.environment?.CLONE_BASE_DIR ?? "";
    const saved = process.env.CLONE_BASE_DIR;

    beforeEach(() => {
      process.env.CLONE_BASE_DIR = cloneBaseDir;
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.CLONE_BASE_DIR;
      else process.env.CLONE_BASE_DIR = saved;
    });

    it("puts a filesystem copy and a GitHub clone on the clones volume, apart from the repo folder", () => {
      const source = "/home/you/code/my-app";
      const copy = resolveLocalPath({ id: "proj1", repoType: "filesystem", repoPath: source });

      expect(copy).toBe(getFsWorkingCopyPath("proj1"));
      expect(copy).toBe(`${cloneBaseDir}/fs/proj1`);
      expect(namedMounts(STACK.services.worker).get(cloneBaseDir)).toBe("clones");
      // The context builder treats only the copy as the app's own checkout.
      expect(isFsWorkingCopyPath(copy)).toBe(true);
      expect(isFsWorkingCopyPath(source)).toBe(false);

      expect(resolveLocalPath({ id: "proj2", repoType: "github_app", repoPath: "owner/repo" })).toBe(
        `${cloneBaseDir}/proj2`
      );
    });
  });
});

describe("what goes into the images", () => {
  /** The context paths a COPY line reads: no flags, no destination. */
  const copySources = (line: string): string[] =>
    line
      .slice("COPY ".length)
      .trim()
      .split(/\s+/)
      .filter((token) => !token.startsWith("--"))
      .slice(0, -1);

  it("leaves every env file out of the build context, at the root and in any subfolder", () => {
    for (const path of [".env", "prisma/.env", "src/app/.env.local"]) {
      expect(isDockerIgnored(path), `.dockerignore keeps ${path}`).toBe(true);
    }
  });

  it("leaves the backup files and an install of the CLI lockfile out of the build context", () => {
    for (const path of [
      "vibeaudit-2026-01-31.dump",
      "vibeaudit-2026-01-31.commit",
      "docker/agent-clis/node_modules/@openai/codex/package.json",
    ]) {
      expect(isDockerIgnored(path), `.dockerignore keeps ${path}`).toBe(true);
    }
    // The image build copies the CLI manifest and lockfile.
    expect(isDockerIgnored("docker/agent-clis/package-lock.json")).toBe(false);
  });

  it("runs the migrate container as a user other than root", () => {
    const target = STACK.services.migrate.build?.target ?? "";
    expect(STAGES.has(target)).toBe(true);
    const user = imageUser(target);
    expect(user, `stage ${target} has no USER`).toBeDefined();
    // `USER root:root` and `USER 0:0` are root too.
    expect(["root", "0"]).not.toContain(user?.split(":")[0]);
    // A compose `user:` would replace the USER of the image.
    expect((STACK.services.migrate as ComposeService).user).toBeUndefined();
  });

  it("gives the worker the production dependencies only, and the migrator the full set", () => {
    const worker = STACK.services.worker.build?.target ?? "";
    expect(stageCopies(worker)).toContain("--from=prod-deps /app/node_modules ./node_modules");
    expect(STAGES.has("prod-deps")).toBe(true);
    expect(instructions("prod-deps", "RUN")).toContain("npm ci --omit=dev --ignore-scripts");
    // The migrator runs the prisma CLI, which is a dev dependency.
    const migrator = STACK.services.migrate.build?.target ?? "";
    expect(stageCopies(migrator)).toContain("--from=deps /app/node_modules ./node_modules");
  });

  it("copies .npmrc with the app's lockfile, before the stage runs npm ci", () => {
    const isCopyOf = (line: string, file: string): boolean =>
      line.startsWith("COPY ") && copySources(line).includes(file);
    const withLockfile = [...STAGES.values()].filter((stage) =>
      stage.lines.some((line) => isCopyOf(line, "package-lock.json"))
    );
    for (const stage of withLockfile) {
      const lockfileAt = stage.lines.findIndex((line) => isCopyOf(line, "package-lock.json"));
      const npmrcAt = stage.lines.findIndex((line) => isCopyOf(line, ".npmrc"));
      const installAt = stage.lines.findIndex((line) => /^RUN\b.*\bnpm ci\b/.test(line));
      const sameCopy = npmrcAt === lockfileAt;
      const beforeInstall = npmrcAt >= 0 && installAt >= 0 && npmrcAt < installAt;
      expect(sameCopy || beforeInstall, `stage ${stage.name} runs npm ci without .npmrc`).toBe(true);
    }
    // The check is not vacuous: both dependency stages copy the lockfile.
    expect(withLockfile.map((stage) => stage.name)).toEqual(expect.arrayContaining(["deps", "prod-deps"]));
  });
});

describe("the privileges of the stack's services", () => {
  type PrivilegedService = ComposeService & {
    cap_drop?: string[];
    cap_add?: string[];
    security_opt?: string[];
  };
  const service = (name: string): PrivilegedService => STACK.services[name] as PrivilegedService;

  // Every service, so a new one gets the same checks.
  const NAMES = Object.keys(STACK.services);
  // The db and redis images start as root: they chown their data directory,
  // then switch to their own uid and gid.
  const STEPS_DOWN_FROM_ROOT = ["db", "redis"];
  const STEP_DOWN_CAPS = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"];

  it("checks every service of the stack", () => {
    expect(NAMES).toEqual(expect.arrayContaining(["db", "redis", "migrate", "web", "worker"]));
  });

  it.each(NAMES)("%s drops every capability and cannot gain privileges", (name) => {
    const { cap_drop, security_opt } = service(name);
    expect(cap_drop).toEqual(["ALL"]);
    expect(security_opt ?? []).toContain("no-new-privileges:true");
  });

  it.each(NAMES.filter((name) => !STEPS_DOWN_FROM_ROOT.includes(name)))(
    "%s adds no capability back",
    (name) => {
      expect(service(name).cap_add).toBeUndefined();
    }
  );

  it.each(STEPS_DOWN_FROM_ROOT)("%s adds back only capabilities its entrypoint needs to step down from root", (name) => {
    const { cap_add } = service(name);
    expect(cap_add, `${name} has no cap_add`).toBeDefined();
    expect(STEP_DOWN_CAPS).toEqual(expect.arrayContaining(cap_add ?? []));
  });

  it("keeps the Redis password out of the command line, and still sets it", () => {
    const redis = service("redis");
    const command = (redis.command ?? []).join(" ");
    expect(command).not.toContain("--requirepass");
    // Compose would put the interpolated value in the container's Cmd.
    expect(command).not.toContain("${REDIS_PASSWORD");
    expect(command).not.toMatch(/(?<!\$)\$REDIS_PASSWORD/);
    // The shell in the container reads the password from the env the
    // healthcheck uses; `$$` stops compose from interpolating it.
    expect(command).toContain("requirepass");
    expect(command).toContain("$$REDISCLI_AUTH");
    expect(redis.environment?.REDISCLI_AUTH).toMatch(/^\$\{REDIS_PASSWORD:\?/);
    // The image's entrypoint steps down to the redis user only when its first
    // argument is redis-server, and its exec chain keeps Redis as PID 1.
    expect(command).toMatch(/\bexec docker-entrypoint\.sh redis-server\b/);
  });
});

describe("the docs and the artifacts they name", () => {
  it("names only services of the self-hosted stack", () => {
    const named = new Set<string>();
    for (const line of DOC_LINES) {
      const match = /^docker compose (?:--env-file \S+ )?-f docker-compose\.prod\.yml (\S+)(.*)$/.exec(line);
      if (!match) continue;
      const tokens = match[2].trim().split(/\s+/).filter(Boolean);
      const operands = tokens.filter((token) => !token.startsWith("-"));
      // exec/run take one service and then a command; stop and up take services.
      if (match[1] === "exec" || match[1] === "run") named.add(operands[0]);
      else operands.forEach((operand) => named.add(operand));
    }
    expect([...named].sort()).toEqual(["db", "migrate", "web", "worker"]);
    for (const service of named) expect(Object.keys(STACK.services)).toContain(service);
  });

  it("runs the CLI logins in a worker image that has both CLIs", () => {
    const programs = inServiceCommands()
      .filter((command) => command.service === "worker")
      .map((command) => command.argv[0]);
    expect(programs).toEqual(expect.arrayContaining(["claude", "codex"]));

    // The image installs both CLIs from their own manifest and lockfile, with no
    // install scripts, into one directory on PATH.
    const AGENT_CLIS = "docker/agent-clis";
    const target = STACK.services.worker.build?.target ?? "";
    expect(chain(target).map((stage) => stage.name)).toContain("runtime-base");
    const copy = stageCopies("runtime-base").find((line) =>
      line.startsWith(`${AGENT_CLIS}/package.json ${AGENT_CLIS}/package-lock.json `)
    );
    expect(copy, `runtime-base does not copy the ${AGENT_CLIS} manifest and lockfile`).toBeDefined();
    const dir = (copy ?? "").split(/\s+/).at(-1)?.replace(/\/+$/, "") ?? "";
    expect(dir).toMatch(/^\/\S+$/);
    expect(instructions("runtime-base", "RUN").join("\n")).toContain(`cd ${dir} && npm ci --ignore-scripts`);
    expect(imageEnv(target).PATH).toContain(`${dir}/node_modules/.bin:`);

    // No global install, and no build ARG for a CLI version (in a stage or
    // before the first FROM): the version lives in the manifest only.
    for (const stage of STAGES.values()) {
      for (const line of stage.lines.filter((line) => line.startsWith("RUN "))) {
        expect(line, `stage ${stage.name}`).not.toMatch(/\bnpm (?:install|i)\b[^&|;]*(?:\s-g\b|\s--global\b)/);
      }
    }
    expect(read("Dockerfile")).not.toMatch(/^\s*ARG\s+\w*(?:CLAUDE|CODEX)\w*/im);

    expect(existsSync(join(ROOT, `${AGENT_CLIS}/package.json`))).toBe(true);
    expect(existsSync(join(ROOT, `${AGENT_CLIS}/package-lock.json`))).toBe(true);
    const manifest = JSON.parse(read(`${AGENT_CLIS}/package.json`)) as {
      dependencies?: Record<string, string>;
    };
    const dependencies = manifest.dependencies ?? {};
    expect(Object.keys(dependencies).sort()).toEqual(["@anthropic-ai/claude-code", "@openai/codex"]);
    for (const [name, version] of Object.entries(dependencies)) {
      // An exact version: no `^`, `~` or range.
      expect(version, name).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    }

    // The lockfile matches the manifest, so `npm ci` installs exactly these versions.
    const lockfile = JSON.parse(read(`${AGENT_CLIS}/package-lock.json`)) as {
      packages?: Record<string, { version?: string; dependencies?: Record<string, string> }>;
    };
    const packages = lockfile.packages ?? {};
    expect(packages[""]?.dependencies).toEqual(dependencies);
    for (const [name, version] of Object.entries(dependencies)) {
      expect(packages[`node_modules/${name}`]?.version, name).toBe(version);
    }
  });

  it("gives the password reset command the script's own usage, and the worker image has the script and tsx", () => {
    const reset = inServiceCommands().find((command) => command.argv.includes("scripts/set-password.ts"));
    expect(reset?.service).toBe("worker");

    const usage = /export const USAGE = "Usage: (.*)";/.exec(read("scripts/set-password.ts"))?.[1];
    expect(reset?.argv.join(" ")).toBe(usage);

    const target = STACK.services.worker.build?.target ?? "";
    expect(stageCopies(target)).toContain("--from=builder /app/scripts ./scripts");
    expect(stageCopies(target)).toContain("--from=prod-deps /app/node_modules ./node_modules");
    // The worker image has the production dependencies only: tsx must be one of them.
    expect("tsx" in (PACKAGE.dependencies ?? {})).toBe(true);
  });

  it("runs the prompt seed with the prisma binary of the migrate image", () => {
    const seed = inServiceCommands().find((command) => command.service === "migrate");
    expect(seed?.argv.slice(0, 3)).toEqual(["node_modules/.bin/prisma", "db", "seed"]);

    const target = (STACK.services.migrate as ComposeService).build?.target ?? "";
    expect(stageCopies(target)).toContain("--from=deps /app/node_modules ./node_modules");
    expect(hasPackage("prisma")).toBe(true);
    expect(read("prisma.config.ts")).toMatch(/seed: "npx tsx prisma\/seed\.ts"/);
  });

  it("backs up and restores with the user and database name of the db service", () => {
    const env = STACK.services.db.environment ?? {};
    const inDb = inServiceCommands().filter((command) => command.service === "db");
    expect(inDb.map((command) => command.argv[0]).sort()).toEqual([
      "createdb",
      "dropdb",
      "pg_dump",
      "pg_restore",
      "pg_restore",
    ]);
    // The first pg_restore only reads the dump (`-f /dev/null`): it connects to
    // no database, so it has no user. Every other command connects.
    const check = inDb.find((command) => command.argv[0] === "pg_restore" && !command.argv.includes("-d"));
    expect(check?.argv.slice(1, 3)).toEqual(["-f", "/dev/null"]);
    const dbCommands = inDb.filter((command) => command !== check);
    for (const { argv } of dbCommands) {
      expect(argv).toContain("-U");
      expect(argv[argv.indexOf("-U") + 1]).toBe(env.POSTGRES_USER);
    }
    const argvOf = (program: string): string[] =>
      dbCommands.find((command) => command.argv[0] === program)?.argv ?? [];
    const lineOf = (program: string): number =>
      DOC_LINES.indexOf(dbCommands.find((command) => command.argv[0] === program)?.line ?? "");

    // tests/integration/scripts/backup-runbook.test.ts runs the backup block:
    // the dump is readable by its owner only.
    const dump = argvOf("pg_dump");
    expect(dump[dump.indexOf("-Fc") + 1]).toBe(env.POSTGRES_DB);

    // The restore goes into an empty database: web and worker stop first, the
    // database is made again, and the dump loads in one transaction or not at
    // all. backup-runbook.test.ts runs the restore block: the order of the
    // steps, the stop at the first failure and the exit code.
    expect(DOC_LINES.slice(lineOf("pg_dump") + 1, lineOf("dropdb"))).toContain(
      "docker compose -f docker-compose.prod.yml stop web worker"
    );
    const dropdb = argvOf("dropdb");
    expect(dropdb).toContain("--force");
    expect(dropdb.at(-1)).toBe(env.POSTGRES_DB);
    const createdb = argvOf("createdb");
    expect(createdb[createdb.indexOf("-O") + 1]).toBe(env.POSTGRES_USER);
    expect(createdb.at(-1)).toBe(env.POSTGRES_DB);
    expect(lineOf("dropdb")).toBeLessThan(lineOf("createdb"));
    expect(lineOf("createdb")).toBeLessThan(lineOf("pg_restore"));

    const restore = argvOf("pg_restore");
    expect(restore).toEqual(expect.arrayContaining(["--exit-on-error", "--single-transaction", "--no-owner"]));
    expect(restore[restore.indexOf("-d") + 1]).toBe(env.POSTGRES_DB);
  });

  /** The text of a `## ` section of SELF-HOSTING.md, without its heading. */
  const selfHostingSection = (heading: string): string =>
    read("SELF-HOSTING.md").split(`\n## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";

  it("tells a stack run from a dev checkout to pass --env-file, so the dev .env does not win", () => {
    const section = selfHostingSection("Run the stack from a dev checkout");
    expect(section).toContain("`--env-file .env.production`");
    expect(section).toMatch(/^docker compose --env-file \.env\.production -f docker-compose\.prod\.yml /m);
  });

  it("lists the build downloads and graph indexing in the contents, and every contents link reaches a section", () => {
    // GitHub's anchor for a heading: lower case, punctuation dropped, spaces to dashes.
    const anchor = (heading: string): string =>
      heading.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");
    const sections = [...read("SELF-HOSTING.md").matchAll(/^## (.+)$/gm)].map((match) => anchor(match[1]));
    const links = [...selfHostingSection("Contents").matchAll(/^- \[[^\]]+\]\(#([^)\s]+)\)$/gm)].map(
      (match) => match[1]
    );

    expect(sections).toEqual(expect.arrayContaining(["what-the-build-downloads", "graph-indexing"]));
    expect(links).toEqual(expect.arrayContaining(["what-the-build-downloads", "graph-indexing"]));
    // Each link reaches a section, in the order of the sections.
    const positions = links.map((link) => sections.indexOf(link));
    links.forEach((link, index) => expect(positions[index], link).toBeGreaterThan(-1));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("opens the port compose publishes by default, on the container port the image serves", () => {
    const [published] = STACK.services.web.ports ?? [];
    const match = /^\$\{VIBEAUDIT_BIND:-([^}]+)\}:\$\{VIBEAUDIT_PORT:-(\d+)\}:(\d+)$/.exec(published);
    expect(match).not.toBeNull();
    const [, bind, port, containerPort] = match!;

    const target = STACK.services.web.build?.target ?? "";
    expect(imageEnv(target).PORT).toBe(containerPort);
    expect(instructions(target, "HEALTHCHECK").join(" ")).toContain(`http://localhost:${containerPort}/`);

    expect(DOC_LINES).toContain(`open http://localhost:${port}`);
    expect(read("SELF-HOSTING.md")).toContain(`published on \`${bind}:${port}\``);
    // init-env.sh writes AUTH_URL for the same default port.
    expect(read("scripts/init-env.sh")).toContain(`port="\${port:-${port}}"`);
  });

  it("removes, on reset, every volume of the stack by the name compose gives it", () => {
    const project = PROD.name;
    const expected = Object.entries(STACK.volumes ?? {})
      .map(([key, volume]) =>
        volume?.external ? composeDefault(volume.name ?? "") : `${project}_${key}`
      )
      .sort();
    expect(expected).toHaveLength(5);

    const reset = DOC_LINES.find((line) => line.startsWith("docker volume rm "));
    expect(reset?.split(/\s+/).slice(3).sort()).toEqual(expected);
    // The volume table lists the same names.
    const table = [...read("SELF-HOSTING.md").matchAll(/^\| `(vibeaudit-selfhost_[a-z-]+)` \|/gm)].map(
      (row) => row[1]
    );
    expect(table.sort()).toEqual(expected);
  });

  it("keeps in the Docker build context every file the images copy from it", () => {
    // Paths the builder makes itself are not read from the context.
    const builtInImage = (path: string) => path.startsWith(".next") || path.startsWith("src/generated");
    const sources: string[] = [];
    for (const name of STAGES.keys()) {
      for (const copy of stageCopies(name)) {
        const tokens = copy.split(/\s+/);
        const fromBuilder = tokens[0] === "--from=builder";
        if (tokens[0].startsWith("--from=") && !fromBuilder) continue;
        const paths = tokens.filter((token) => !token.startsWith("--")).slice(0, -1);
        for (const path of paths) {
          const relative = fromBuilder ? path.replace(/^\/app\/?/, "") : path;
          if (relative === "." || builtInImage(relative)) continue;
          sources.push(relative);
        }
      }
    }
    expect(sources).toEqual(expect.arrayContaining(["scripts", "src", "prisma", "package.json"]));
    for (const path of sources) {
      expect(existsSync(join(ROOT, path)), `${path} does not exist`).toBe(true);
      expect(isDockerIgnored(path), `.dockerignore drops ${path}`).toBe(false);
    }
    // The matcher is not vacuous: it drops what it must.
    expect(isDockerIgnored("docs/00_reference/x.md")).toBe(true);
    expect(isDockerIgnored("src/generated/prisma/client.ts")).toBe(true);
  });

  it("runs ./scripts/init-env.sh, and the file is executable", () => {
    expect(DOC_LINES).toContain("./scripts/init-env.sh");
    expect(statSync(join(ROOT, "scripts/init-env.sh")).mode & 0o111).not.toBe(0);
  });

  it("sets up dev with the dev stack's volume names, host ports and npm scripts", () => {
    const readme = read("README.md");
    const created = bashLines("README.md")
      .filter((line) => line.startsWith("docker volume create "))
      .map((line) => line.split(/\s+/)[3])
      .sort();
    const devVolumes = Object.values(DEV.volumes ?? {})
      .map((volume) => volume?.name ?? "")
      .sort();
    expect(created).toEqual(devVolumes);

    const db = hostPort(DEV_OVERRIDE.services.db.ports?.[0] ?? "");
    const redis = hostPort(DEV_OVERRIDE.services.redis.ports?.[0] ?? "");
    expect(readme).toContain(`Postgres on \`localhost:${db.host}\` and Redis on \`localhost:${redis.host}\``);

    const scripts = bashLines("README.md").flatMap((line) => [...line.matchAll(/npm run (\S+)/g)].map((m) => m[1]));
    expect(scripts).toEqual(expect.arrayContaining(["db:migrate", "db:seed", "dev"]));
    for (const script of scripts) expect(Object.keys(PACKAGE.scripts)).toContain(script);

    const devPort = /next dev [^"]*-p (\d+)/.exec(PACKAGE.scripts.dev)?.[1];
    expect(readme).toContain(`Next.js on http://localhost:${devPort}`);
  });
});

describe("CI and the scripts it runs", () => {
  type Job = {
    env?: Record<string, string>;
    services?: Record<string, { image?: string; env?: Record<string, string>; ports?: string[] }>;
    steps?: Array<{ run?: string }>;
  };
  const CI = parseYaml(read(".github/workflows/ci.yml")) as { jobs: Record<string, Job> };
  const npmRuns = (job: Job): string[] =>
    (job.steps ?? []).flatMap((step) => [...(step.run ?? "").matchAll(/npm run (\S+)/g)].map((m) => m[1]));

  it("runs only npm scripts that package.json defines", () => {
    const scripts = Object.values(CI.jobs).flatMap(npmRuns);
    expect(scripts).toEqual(
      expect.arrayContaining(["lint", "check", "test:unit", "test:components", "test:integration", "test:db", "test:migrate-check"])
    );
    for (const script of scripts) expect(Object.keys(PACKAGE.scripts)).toContain(script);
  });

  it.each(["db", "migrate-check"])(
    "job %s gives its database script the database its postgres service runs",
    (name) => {
      const job = CI.jobs[name];
      const env = job.env ?? {};
      const postgres = job.services?.postgres ?? {};
      const [script] = npmRuns(job).filter((run) => run.startsWith("test:"));
      const file = /bash (scripts\/\S+\.sh)/.exec(PACKAGE.scripts[script])?.[1] ?? "";
      const body = read(file);

      // Every variable the script requires is set by the job.
      const required = [...body.matchAll(/\$\{([A-Z_]+):\?/g)].map((m) => m[1]);
      expect(required).toContain("POSTGRES_PASSWORD");
      for (const key of required) expect(env, `${name} misses ${key}`).toHaveProperty(key);

      // The job's values reach the service the job starts.
      const { host, container } = hostPort(postgres.ports?.[0] ?? "");
      expect(container).toBe("5432");
      expect(env.POSTGRES_PORT).toBe(host);
      expect(env.POSTGRES_HOST).toBe("127.0.0.1");
      expect(env.POSTGRES_USER).toBe(postgres.env?.POSTGRES_USER);
      expect(env.POSTGRES_PASSWORD).toBe(postgres.env?.POSTGRES_PASSWORD);
      for (const key of ["POSTGRES_HOST", "POSTGRES_PORT", "POSTGRES_USER", "TEST_DB_NAME"]) {
        expect(body).toContain(`\${${key}:-`);
      }

      // The same host port as the dev stack, so the script default works in both.
      expect(host).toBe(hostPort(DEV_OVERRIDE.services.db.ports?.[0] ?? "").host);
      expect(body).toContain(`DB_PORT="\${POSTGRES_PORT:-${host}}"`);
      const redisPort = job.services?.redis?.ports?.[0];
      if (env.REDIS_URL) expect(env.REDIS_URL).toBe(`redis://127.0.0.1:${hostPort(redisPort ?? "").host}`);
    }
  );

  it("pins the postgres and redis images of both compose stacks", () => {
    const images = (kind: "postgres" | "redis") => [
      ...new Set(
        Object.values(CI.jobs)
          .map((job) => job.services?.[kind]?.image)
          .filter((image): image is string => Boolean(image))
      ),
    ];
    expect(images("postgres")).toEqual([DEV.services.db.image]);
    expect(images("redis")).toEqual([DEV.services.redis.image]);
    expect(STACK.services.db.image).toBe(DEV.services.db.image);
    expect(STACK.services.redis.image).toBe(DEV.services.redis.image);
  });
});

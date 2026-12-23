// @vitest-environment node
/**
 * scripts/init-env.sh writes the self-hosted env file. It runs here
 * against a `docker` stub that keeps volumes as files, with a scrubbed
 * environment, and writes only under a temp dir.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const REPO = resolve(__dirname, "../../..");
const SCRIPT = join(REPO, "scripts/init-env.sh");
// The default volume names of the self-hosted stack. The dev stack
// (docker-compose.yml) uses vibeaudit-oss_data and vibeaudit-oss_redis.
const DB_VOLUME = "vibeaudit-selfhost_data";
const REDIS_VOLUME = "vibeaudit-selfhost_redis";
const REAL_OPENSSL = execFileSync("sh", ["-c", "command -v openssl"], { encoding: "utf8" }).trim();

let dir: string;
let envFile: string;
let volumes: string;
let stubBin: string;

async function writeStub(name: string, body: string) {
  const path = join(stubBin, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibeaudit-init-env-"));
  envFile = join(dir, "selfhost.conf");
  volumes = join(dir, "volumes");
  stubBin = join(dir, "bin");
  execFileSync("mkdir", ["-p", volumes, stubBin, join(dir, "home")]);
  // `docker volume inspect|create NAME`: a volume is a file under `volumes`.
  await writeStub(
    "docker",
    [
      'case "$1 $2" in',
      `  "volume inspect") [ -e "${volumes}/$3" ] ;;`,
      `  "volume create") : > "${volumes}/$3" ;;`,
      "  *) echo \"docker stub: unexpected $*\" >&2; exit 64 ;;",
      "esac",
    ].join("\n")
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(args: string[], extraEnv: Record<string, string> = {}) {
  const result = spawnSync("bash", [SCRIPT, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${stubBin}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`,
      HOME: join(dir, "home"),
      VIBEAUDIT_ENV_FILE: envFile,
      ...extraEnv,
    },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

async function readValues(): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const line of (await readFile(envFile, "utf8")).split("\n")) {
    const match = /^([A-Z0-9_]+)="(.*)"$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

describe("init-env.sh --force", () => {
  it("keeps the port, the bind address and the app URL of the file it replaces", async () => {
    const first = run([join(dir, "code")], { VIBEAUDIT_PORT: "3136", VIBEAUDIT_BIND: "0.0.0.0" });
    expect(first.status, first.output).toBe(0);

    const second = run(["--force"]);

    expect(second.status, second.output).toBe(0);
    expect(await readValues()).toMatchObject({
      VIBEAUDIT_PORT: "3136",
      VIBEAUDIT_BIND: "0.0.0.0",
      AUTH_URL: "http://localhost:3136",
      NEXT_PUBLIC_APP_URL: "http://localhost:3136",
    });
  });

  it("keeps a public app URL set by hand", async () => {
    expect(run([join(dir, "code")]).status).toBe(0);
    const values = await readValues();
    const edited = (await readFile(envFile, "utf8"))
      .replace(`AUTH_URL="${values.AUTH_URL}"`, 'AUTH_URL="https://audit.example.com"')
      .replace(
        `NEXT_PUBLIC_APP_URL="${values.NEXT_PUBLIC_APP_URL}"`,
        'NEXT_PUBLIC_APP_URL="https://audit.example.com"'
      );
    await writeFile(envFile, edited);

    expect(run(["--force"]).status).toBe(0);

    expect(await readValues()).toMatchObject({
      AUTH_URL: "https://audit.example.com",
      NEXT_PUBLIC_APP_URL: "https://audit.example.com",
    });
  });

  it("keeps the last line of a key, as Compose does", async () => {
    expect(run([join(dir, "code")]).status).toBe(0);
    const old = await readFile(envFile, "utf8");
    await writeFile(
      envFile,
      `${old}\nVIBEAUDIT_PORT="3200"\nAUTH_URL="https://audit.example.com"\n`
    );

    const second = run(["--force"]);

    expect(second.status, second.output).toBe(0);
    expect(await readValues()).toMatchObject({
      VIBEAUDIT_PORT: "3200",
      AUTH_URL: "https://audit.example.com",
    });
  });

  it("reads a single-quoted value and an `export` line, as Compose does", async () => {
    expect(run([join(dir, "code")]).status).toBe(0);
    const old = await readFile(envFile, "utf8");
    await writeFile(
      envFile,
      `${old}\nexport VIBEAUDIT_PORT=3300\nAUTH_URL='https://audit.example.com'\n`
    );

    const second = run(["--force"]);

    expect(second.status, second.output).toBe(0);
    expect(await readValues()).toMatchObject({
      VIBEAUDIT_PORT: "3300",
      AUTH_URL: "https://audit.example.com",
    });
  });

  it("lets the shell's port win, and the app URL follows it", async () => {
    expect(run([join(dir, "code")], { VIBEAUDIT_PORT: "3136" }).status).toBe(0);

    const second = run(["--force"], { VIBEAUDIT_PORT: "3200" });

    expect(second.status, second.output).toBe(0);
    expect(await readValues()).toMatchObject({
      VIBEAUDIT_PORT: "3200",
      AUTH_URL: "http://localhost:3200",
      NEXT_PUBLIC_APP_URL: "http://localhost:3200",
    });
  });
});

describe("init-env.sh, first run", () => {
  it("writes the self-hosted volume names and creates those volumes", async () => {
    const result = run([join(dir, "code")]);

    expect(result.status, result.output).toBe(0);
    expect(await readValues()).toMatchObject({
      VIBEAUDIT_DB_VOLUME: DB_VOLUME,
      VIBEAUDIT_REDIS_VOLUME: REDIS_VOLUME,
    });
    expect((await readdir(volumes)).sort()).toEqual([DB_VOLUME, REDIS_VOLUME]);
  });

  it("warns when the database volume already exists, and says how to pick another", async () => {
    await writeFile(join(volumes, DB_VOLUME), "");

    const result = run([join(dir, "code")]);

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(`warning: volume ${DB_VOLUME} already exists`);
    // The file is written by now, so a new name takes effect only with --force.
    expect(result.output).toContain("--force");
  });

  it("takes another volume name with --force, as the warning says", async () => {
    await writeFile(join(volumes, DB_VOLUME), "");
    expect(run([join(dir, "code")]).status).toBe(0);

    const second = run(["--force"], { VIBEAUDIT_DB_VOLUME: "fresh_data" });

    expect(second.status, second.output).toBe(0);
    expect(await readValues()).toMatchObject({
      VIBEAUDIT_DB_VOLUME: "fresh_data",
    });
    expect(existsSync(join(volumes, "fresh_data"))).toBe(true);
  });

  // The root is bind-mounted at the same path in web and worker: these would
  // hide the app, node or the CLI volumes there.
  it.each(["/", "/var/lib", "/usr/local/bin", "/app"])(
    "refuses FS_PROJECT_ROOT %s, which would hide an image path, and writes no file",
    (root) => {
      const result = run([root]);

      expect(result.status, result.output).not.toBe(0);
      expect(result.output).toMatch(/would hide/);
      expect(existsSync(envFile)).toBe(false);
    }
  );

  it("stops and writes no file when openssl fails", async () => {
    await writeStub(
      "openssl",
      `case "$*" in *-base64*) exit 1 ;; esac\nexec "${REAL_OPENSSL}" "$@"`
    );

    const result = run([join(dir, "code")]);

    expect(result.status).not.toBe(0);
    expect(existsSync(envFile)).toBe(false);
  });
});

describe("init-env.sh, existing file without --force", () => {
  it.each([
    ["VIBEAUDIT_DB_VOLUME", DB_VOLUME],
    ["VIBEAUDIT_REDIS_VOLUME", REDIS_VOLUME],
  ])("refuses a %s that differs from the file, and changes nothing", async (key, inFile) => {
    expect(run([join(dir, "code")]).status).toBe(0);
    const fileBefore = await readFile(envFile);
    const volumesBefore = (await readdir(volumes)).sort();

    const second = run([], { [key]: "other_volume" });

    expect(second.status, second.output).not.toBe(0);
    expect(second.output).toContain(inFile);
    expect(second.output).toContain("--force");
    expect(await readFile(envFile)).toEqual(fileBefore);
    expect((await readdir(volumes)).sort()).toEqual(volumesBefore);
  });

  it("accepts a volume name that equals the one in the file", async () => {
    expect(run([join(dir, "code")]).status).toBe(0);

    const second = run([], {
      VIBEAUDIT_DB_VOLUME: DB_VOLUME,
      VIBEAUDIT_REDIS_VOLUME: REDIS_VOLUME,
    });

    expect(second.status, second.output).toBe(0);
  });

  it("checks and creates the volumes that the file names", async () => {
    const first = run([join(dir, "code")], {
      VIBEAUDIT_DB_VOLUME: "custom_data",
      VIBEAUDIT_REDIS_VOLUME: "custom_redis",
    });
    expect(first.status, first.output).toBe(0);
    await rm(join(volumes, "custom_data"));
    await rm(join(volumes, "custom_redis"));

    const second = run([]);

    expect(second.status, second.output).toBe(0);
    expect((await readdir(volumes)).sort()).toEqual(["custom_data", "custom_redis"]);
  });
});

describe("the self-hosted compose files", () => {
  const readYaml = (path: string) =>
    parseYaml(readFileSync(join(REPO, path), "utf8")) as {
      name?: string;
      volumes?: Record<string, { name?: string }>;
    };

  // `${VAR:-default}` -> [VAR, default]
  function volumeDefault(spec: string | undefined): [string, string] {
    const match = /^\$\{([A-Z_]+):-([^}]+)\}$/.exec(spec ?? "");
    if (!match) throw new Error(`expected \${VAR:-default}, got ${spec}`);
    return [match[1], match[2]];
  }

  it("have their own project name and volume names, apart from the dev stack", () => {
    const prod = readYaml("docker-compose.prod.yml");
    const services = readYaml("docker-compose.prod.services.yml");
    const dev = readYaml("docker-compose.yml");

    // Without a name, Compose takes the folder name, the same as the dev stack.
    expect(prod.name).toBe("vibeaudit-selfhost");
    const devVolumes = Object.values(dev.volumes ?? {}).map((volume) => volume.name);
    for (const volume of Object.values(services.volumes ?? {})) {
      if (volume?.name === undefined) continue;
      expect(devVolumes).not.toContain(volumeDefault(volume.name)[1]);
    }
  });

  it("use the volume names that init-env.sh writes and creates", async () => {
    const services = readYaml("docker-compose.prod.services.yml");
    expect(run([join(dir, "code")]).status).toBe(0);
    const values = await readValues();

    const db = volumeDefault(services.volumes?.["vibeaudit-data"]?.name);
    const redis = volumeDefault(services.volumes?.["vibeaudit-redis"]?.name);

    expect(values[db[0]]).toBe(db[1]);
    expect(values[redis[0]]).toBe(redis[1]);
  });
});

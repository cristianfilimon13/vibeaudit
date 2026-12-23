// @vitest-environment node
/**
 * The blocks of SELF-HOSTING.md → "Back up and restore" run here, as the doc
 * prints them, in bash. `docker` and `git` are stubs on PATH, so no call
 * reaches a real database or repository. The working directory is a temp dir
 * with a fake env file, and the environment is only PATH, HOME and the paths
 * the stubs write to.
 *
 * The backup block must make the dump readable by its owner only, and must
 * leave the umask of the shell as it was: a `git pull` in a shell with umask
 * 077 writes source files that the image build copies unreadable for the app.
 *
 * The restore block must delete nothing when the dump cannot be read, must
 * stop at the first failure, and must work again after a failure. The block
 * that starts the release of the dump must start nothing when the checkout
 * fails.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO = resolve(__dirname, "../../..");
const ENV_FILE = ".env.production";

/** The first ```bash block of the "Back up and restore" section that has `text`. */
function runbookBlock(text: string): string {
  const section = readFileSync(join(REPO, "SELF-HOSTING.md"), "utf8")
    .split("\n## Back up and restore\n")[1]
    ?.split("\n## ")[0];
  const block = [...(section ?? "").matchAll(/```bash\n([\s\S]*?)```/g)]
    .map((match) => match[1])
    .find((block) => block.includes(text));
  if (!block) throw new Error(`SELF-HOSTING.md → Back up and restore has no bash block with ${text}`);
  return block;
}

let dir: string;
let work: string;
let stubBin: string;

async function stub(name: string, body: string) {
  const path = join(stubBin, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibeaudit-backup-runbook-"));
  work = join(dir, "checkout");
  stubBin = join(dir, "bin");
  mkdirSync(work);
  mkdirSync(stubBin);
  // The dump goes to stdout, like `pg_dump -Fc` through `exec -T`.
  await stub("docker", "printf 'PGDMP-stub\\n'");
  await stub("git", "printf '0123456789abcdef0123456789abcdef01234567\\n'");
  await writeFile(join(work, ENV_FILE), "KEY=value\n", { mode: 0o600 });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Runs the block in bash, from a shell with umask 022, and prints the umask after it. */
function runBlock() {
  return spawnSync("bash", ["-c", `umask 022\n${runbookBlock("pg_dump")}\numask`], {
    cwd: work,
    env: { PATH: `${stubBin}:/usr/bin:/bin`, HOME: dir },
    encoding: "utf8",
  });
}

describe("SELF-HOSTING.md backup block", () => {
  it("writes the dump for its owner only, and leaves the umask of the shell as it was", async () => {
    const result = runBlock();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n").at(-1)).toBe("0022");

    const files = await readdir(work);
    const dump = files.find((name) => /^vibeaudit-\d{4}-\d{2}-\d{2}\.dump$/.test(name));
    const commit = files.find((name) => /^vibeaudit-\d{4}-\d{2}-\d{2}\.commit$/.test(name));
    expect(dump, `files: ${files.join(", ")}`).toBeDefined();
    expect(commit, `files: ${files.join(", ")}`).toBeDefined();

    expect(readFileSync(join(work, dump!), "utf8")).toBe("PGDMP-stub\n");
    expect((await stat(join(work, dump!))).mode & 0o777).toBe(0o600);
    // A file written after the dump gets the umask of the shell.
    expect((await stat(join(work, commit!))).mode & 0o777).toBe(0o644);
    // `cp -p` keeps the mode of the env file.
    expect((await stat(join(work, `${ENV_FILE}.backup`))).mode & 0o777).toBe(0o600);
  });

  it("names the dump and the .commit file with the same day when the backup runs past midnight", async () => {
    // The first `date` call is before midnight, every later one after it.
    await stub(
      "date",
      [
        'n="$(cat "$HOME/date-calls" 2>/dev/null || echo 0)"',
        'echo "$((n + 1))" > "$HOME/date-calls"',
        'if [ "$n" = 0 ]; then echo 2026-01-31; else echo 2026-02-01; fi',
      ].join("\n")
    );
    const result = runBlock();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const files = (await readdir(work)).filter((name) => name.startsWith("vibeaudit-")).sort();
    expect(files).toEqual(["vibeaudit-2026-01-31.commit", "vibeaudit-2026-01-31.dump"]);
  });
});

/**
 * A `docker` that keeps the state of the vibeaudit database in a file: `data`,
 * `none`, `empty` or `restored`. It logs each call. pg_restore reads the dump
 * from stdin and fails on anything but a good dump, as on a short or damaged
 * file. dropdb fails on a missing database unless it has `--if-exists`.
 * createdb fails while the `fail-createdb` file exists.
 */
const DOCKER_WITH_A_DATABASE = `
printf '%s\\n' "$*" >> "$CALLS"
db="$(cat "$STATE/db")"
case " $* " in
  *" pg_restore "*)
    [ "$(cat)" = "PGDMP-good" ] || { echo "pg_restore: error: could not read from input file: end of file" >&2; exit 1; }
    case " $* " in
      *" -d "*) [ "$db" = empty ] || exit 1; echo restored > "$STATE/db" ;;
    esac
    ;;
  *" dropdb "*)
    if [ "$db" = none ]; then
      case " $* " in
        *" --if-exists "*) ;;
        *) echo 'dropdb: error: database "vibeaudit" does not exist' >&2; exit 1 ;;
      esac
    fi
    echo none > "$STATE/db"
    ;;
  *" createdb "*)
    [ ! -e "$STATE/fail-createdb" ] || { echo "createdb: error: connection failed" >&2; exit 1; }
    [ "$db" = none ] || { echo 'createdb: error: database "vibeaudit" already exists' >&2; exit 1; }
    echo empty > "$STATE/db"
    ;;
esac
`;

describe("SELF-HOSTING.md restore blocks", () => {
  const DUMP = "vibeaudit-2026-01-31.dump";
  let state: string;
  let calls: string;

  beforeEach(async () => {
    state = join(dir, "state");
    calls = join(dir, "calls.log");
    mkdirSync(state);
    await writeFile(join(state, "db"), "data\n");
    await writeFile(calls, "");
    await stub("docker", DOCKER_WITH_A_DATABASE);
    await stub("git", `printf 'git %s\\n' "$*" >> "$CALLS"\n[ ! -e "$STATE/fail-git" ] || exit 1`);
  });

  /** Runs a block in bash and returns the result, the calls the stubs got and the database state. */
  function run(text: string) {
    const result = spawnSync("bash", ["-c", runbookBlock(text)], {
      cwd: work,
      env: { PATH: `${stubBin}:/usr/bin:/bin`, HOME: dir, CALLS: calls, STATE: state },
      encoding: "utf8",
    });
    const log = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
    return { ...result, log, db: readFileSync(join(state, "db"), "utf8").trim(), exit: result.stdout.trim() };
  }
  const steps = (log: string[]) =>
    log.map((line) =>
      line.includes("pg_restore -f /dev/null")
        ? "check"
        : (/\b(stop|dropdb|createdb|pg_restore|up)\b/.exec(line)?.[1] ?? line)
    );

  it("checks the dump, stops the app, makes the database again and loads the dump", async () => {
    await writeFile(join(work, DUMP), "PGDMP-good");
    const result = run("dropdb");
    expect(result.stderr).toBe("");
    expect(result.exit).toBe("0");
    expect(steps(result.log)).toEqual(["check", "stop", "dropdb", "createdb", "pg_restore"]);
    expect(result.db).toBe("restored");
  });

  it.each([
    ["a missing dump", null],
    ["a short or damaged dump", "PGDMP-tru"],
  ])("deletes nothing for %s", async (_label, content) => {
    if (content !== null) await writeFile(join(work, DUMP), content);
    const result = run("dropdb");
    expect(result.exit).not.toBe("0");
    expect(steps(result.log)).not.toContain("stop");
    expect(steps(result.log)).not.toContain("dropdb");
    expect(result.db).toBe("data");
  });

  it("stops at a failed createdb, and the same block restores the dump when it runs again", async () => {
    await writeFile(join(work, DUMP), "PGDMP-good");
    await writeFile(join(state, "fail-createdb"), "");
    const failed = run("dropdb");
    expect(failed.exit).not.toBe("0");
    expect(failed.stderr).toContain("createdb: error");
    expect(steps(failed.log)).toEqual(["check", "stop", "dropdb", "createdb"]);
    expect(failed.db).toBe("none");

    await rm(join(state, "fail-createdb"));
    await writeFile(calls, "");
    const again = run("dropdb");
    expect(again.stderr).toBe("");
    expect(again.exit).toBe("0");
    expect(again.db).toBe("restored");
  });

  it("starts the stack after the checkout of the commit in the .commit file", async () => {
    await writeFile(join(work, "vibeaudit-2026-01-31.commit"), "0123456789abcdef0123456789abcdef01234567\n");
    const result = run("git checkout");
    expect(result.status).toBe(0);
    expect(result.log).toEqual([
      "git checkout 0123456789abcdef0123456789abcdef01234567",
      "compose -f docker-compose.prod.yml up -d --build",
    ]);
  });

  it.each([
    ["the .commit file is missing", false],
    ["git checkout fails", true],
  ])("starts nothing when %s", async (_label, commitFileAndFailingGit) => {
    if (commitFileAndFailingGit) {
      await writeFile(join(work, "vibeaudit-2026-01-31.commit"), "0123456789abcdef0123456789abcdef01234567\n");
      await writeFile(join(state, "fail-git"), "");
    }
    const result = run("git checkout");
    expect(result.status).not.toBe(0);
    expect(result.log.filter((line) => line.startsWith("compose"))).toEqual([]);
  });
});
